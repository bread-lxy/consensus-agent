import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { createModelFetch, type ModelFetch } from "./runtime/model-network.js";
import {
  fetchSource,
  resolvePublicTarget,
  type SourceDocument,
  SourceError,
  validateSourceUrl,
} from "./sources/index.js";
import type { ResearchCredentials } from "./tool-settings.js";

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(
    (value) =>
      Number.isFinite(Date.parse(value)) &&
      new Date(value).toISOString().slice(0, 10) === value,
    "Invalid calendar date",
  );
const asOfSchema = z.union([isoDate, z.string().datetime({ offset: true })]);
function cutoffDetails(asOf: string) {
  if (asOf.length === 10)
    return { instant: Number.POSITIVE_INFINITY, day: asOf, intraday: false };
  const instant = Date.parse(asOf);
  // EDGAR filingDate is a US Eastern calendar date; acceptanceDateTime is an instant.
  const day = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(instant));
  return { instant, day, intraday: true };
}
export const SearchInput = z
  .object({
    query: z.string().trim().min(2).max(2000),
    provider: z.enum(["tavily", "exa"]).default("tavily"),
    domains: z
      .array(
        z
          .string()
          .trim()
          .regex(/^(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+[a-z]{2,}$/i),
      )
      .max(30)
      .optional(),
    language: z.enum(["zh", "en"]).optional(),
    startDate: isoDate.optional(),
    endDate: isoDate.optional(),
    limit: z.number().int().min(1).max(20).default(10),
  })
  .strict()
  .refine(
    (value) =>
      !value.startDate || !value.endDate || value.startDate <= value.endDate,
    "Start date must precede end date",
  );
export type SearchInput = z.input<typeof SearchInput>;
export interface SearchResult {
  provider: "tavily" | "exa";
  query: string;
  searchedAt: string;
  requestId: string | null;
  results: Array<{
    url: string;
    title: string;
    snippet: string;
    rank: number;
    publishedAt: string | null;
    dateBasis: "provider_estimate" | "unknown";
  }>;
  usage: { requests: number; credits?: number; costUsd?: number };
  warnings: string[];
}
export class ResearchProviderError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly statusCode = 502,
    readonly retryAfter: string | null = null,
  ) {
    super(message);
  }
}
const object = z.record(z.unknown());
function date(value: unknown): string | null {
  return typeof value === "string" && Number.isFinite(Date.parse(value))
    ? new Date(value).toISOString()
    : null;
}
function string(value: unknown) {
  return typeof value === "string" ? value : "";
}
function number(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}
async function boundedJson(response: Response) {
  const reader = response.body?.getReader();
  if (!reader)
    throw new ResearchProviderError(
      "研究工具返回空响应",
      "TOOL_EMPTY_RESPONSE",
    );
  let bytes = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > 16 * 1024 * 1024) {
        await reader.cancel();
        throw new ResearchProviderError(
          "研究工具响应超过大小限制",
          "TOOL_RESPONSE_LIMIT",
        );
      }
      chunks.push(value);
    }
    try {
      return object.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    } catch {
      throw new ResearchProviderError(
        "研究工具返回无效的数据格式",
        "TOOL_INVALID_RESPONSE",
      );
    }
  } finally {
    reader.releaseLock();
  }
}
let secSlot = Promise.resolve();
let secLastRequest = 0;
async function reserveSecSlot(signal?: AbortSignal) {
  const slot = secSlot.then(async () => {
    signal?.throwIfAborted();
    await delay(Math.max(0, secLastRequest + 250 - Date.now()), undefined, {
      signal,
    });
    secLastRequest = Date.now();
  });
  secSlot = slot.catch(() => undefined);
  await slot;
}

/** External discovery never creates evidence; callers must separately save verified source documents. */
export class ResearchProviders {
  private readonly transport: ModelFetch;
  constructor(
    private readonly credentials: ResearchCredentials,
    options: { fetch?: ModelFetch } = {},
  ) {
    this.transport = options.fetch ?? createModelFetch();
  }
  private key(provider: "tavily" | "exa" | "firecrawl") {
    const connection = this.credentials.providers[provider];
    if (!connection.enabled || !connection.apiKey)
      throw new ResearchProviderError(
        `请先在研究工具设置中配置并启用 ${provider}`,
        "TOOL_NOT_CONFIGURED",
        422,
      );
    return connection.apiKey;
  }
  private async request(url: string, init: RequestInit, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(60000);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const response = await this.transport(url, {
        ...init,
        signal: combined,
        redirect: "error",
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new ResearchProviderError(
          response.status === 429
            ? "研究工具暂时限流，请稍后继续"
            : response.status === 401 || response.status === 403
              ? "研究工具认证失败，请检查配置"
              : `研究工具请求失败（HTTP ${response.status}）`,
          response.status === 429 ? "TOOL_RATE_LIMIT" : "TOOL_PROVIDER_ERROR",
          502,
          response.headers.get("retry-after"),
        );
      }
      return {
        body: await boundedJson(response),
        requestId: response.headers.get("x-request-id"),
      };
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (timeout.aborted)
        throw new ResearchProviderError(
          "研究工具请求超时",
          "TOOL_TIMEOUT",
          504,
        );
      if (error instanceof ResearchProviderError) throw error;
      // Provider and transport exceptions may echo the request, including credentials.
      throw new ResearchProviderError("研究工具连接失败", "TOOL_NETWORK_ERROR");
    }
  }
  async search(
    rawInput: SearchInput,
    signal?: AbortSignal,
  ): Promise<SearchResult> {
    const input = SearchInput.parse(rawInput);
    const key = this.key(input.provider);
    const { body, requestId } = await this.request(
      input.provider === "tavily"
        ? "https://api.tavily.com/search"
        : "https://api.exa.ai/search",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(input.provider === "tavily"
            ? { Authorization: `Bearer ${key}` }
            : { "x-api-key": key }),
        },
        body: JSON.stringify(
          input.provider === "tavily"
            ? {
                query: input.query,
                max_results: input.limit,
                search_depth: "advanced",
                include_answer: false,
                include_raw_content: false,
                include_usage: true,
                include_published_date: true,
                ...(input.domains?.length
                  ? { include_domains: input.domains }
                  : {}),
                ...(input.language ? { language: input.language } : {}),
                ...(input.startDate ? { start_date: input.startDate } : {}),
                ...(input.endDate ? { end_date: input.endDate } : {}),
              }
            : {
                query: input.query,
                type: "auto",
                numResults: input.limit,
                contents: { highlights: true },
                ...(input.domains?.length
                  ? { includeDomains: input.domains }
                  : {}),
                ...(input.startDate
                  ? { startPublishedDate: `${input.startDate}T00:00:00.000Z` }
                  : {}),
                ...(input.endDate
                  ? { endPublishedDate: `${input.endDate}T23:59:59.999Z` }
                  : {}),
              },
        ),
      },
      signal,
    );
    if (!Array.isArray(body.results))
      throw new ResearchProviderError(
        "搜索服务没有返回结果列表",
        "TOOL_INVALID_RESPONSE",
      );
    const warnings = [
      "搜索服务日期为发布或更新时间估计，不能代替原文日期核验；搜索摘要不能作为最终引用证据。",
    ];
    if (input.provider === "exa" && input.language)
      warnings.push("Exa 由查询文本表达语言偏好，不保证结果语言过滤。");
    const results: SearchResult["results"] = [];
    for (const [index, item] of body.results.slice(0, input.limit).entries()) {
      const parsed = object.safeParse(item);
      if (!parsed.success) continue;
      const source = parsed.data;
      let url: string;
      try {
        url = validateSourceUrl(string(source.url)).href;
      } catch {
        warnings.push(`已排除无效来源地址（结果 ${index + 1}）`);
        continue;
      }
      const publishedAt = date(source.published_date ?? source.publishedDate);
      const snippet =
        string(source.content) ||
        (Array.isArray(source.highlights)
          ? source.highlights
              .filter((v): v is string => typeof v === "string")
              .join("\n")
          : "");
      results.push({
        url,
        title: string(source.title).slice(0, 1000),
        snippet: snippet.slice(0, 12000),
        rank: index + 1,
        publishedAt,
        dateBasis: publishedAt ? "provider_estimate" : "unknown",
      });
    }
    const usage = object.safeParse(body.usage).success
      ? (body.usage as Record<string, unknown>)
      : {};
    const cost = object.safeParse(body.costDollars).success
      ? (body.costDollars as Record<string, unknown>)
      : {};
    return {
      provider: input.provider,
      query: input.query,
      searchedAt: new Date().toISOString(),
      requestId: string(body.request_id ?? body.requestId) || requestId,
      results,
      usage: {
        requests: 1,
        ...(number(usage.credits) !== undefined
          ? { credits: number(usage.credits) }
          : {}),
        ...(number(cost.total) !== undefined
          ? { costUsd: number(cost.total) }
          : {}),
      },
      warnings,
    };
  }
  async fetch(
    url: string,
    options: { dataDir: string; signal?: AbortSignal },
  ): Promise<SourceDocument> {
    // Validate before any third-party service sees the target URL.
    await resolvePublicTarget(
      validateSourceUrl(url),
      undefined,
      options.signal,
    );
    try {
      const document = await fetchSource(url, {
        ...options,
        docling: this.credentials.doclingEnabled,
      });
      if (document.content.trim().length >= 150 || document.kind !== "web")
        return document;
      if (
        !this.credentials.providers.firecrawl.enabled ||
        !this.credentials.providers.firecrawl.apiKey
      )
        return document;
    } catch (error) {
      options.signal?.throwIfAborted();
      if (
        error instanceof SourceError &&
        (error.code.startsWith("UNSAFE_") ||
          [
            "INVALID_URL",
            "INVALID_DATA_PATH",
            "ABORTED",
            "DOCLING_NOT_INSTALLED",
            "DOCLING_PARTIAL_DOCUMENT",
          ].includes(error.code))
      )
        throw error;
      if (
        !this.credentials.providers.firecrawl.enabled ||
        !this.credentials.providers.firecrawl.apiKey
      )
        throw error;
    }
    return this.render(url, options);
  }
  private async render(
    url: string,
    options: { dataDir: string; signal?: AbortSignal },
  ): Promise<SourceDocument> {
    if (!isAbsolute(options.dataDir))
      throw new ResearchProviderError(
        "来源目录必须为绝对路径",
        "INVALID_DATA_PATH",
        400,
      );
    const { body, requestId } = await this.request(
      "https://api.firecrawl.dev/v2/scrape",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: `Bearer ${this.key("firecrawl")}`,
        },
        body: JSON.stringify({
          url,
          formats: ["markdown", "rawHtml"],
          onlyMainContent: true,
          timeout: 45000,
        }),
      },
      options.signal,
    );
    const data = object.safeParse(body.data);
    if (
      body.success !== true ||
      !data.success ||
      !string(data.data.markdown).trim()
    )
      throw new ResearchProviderError(
        "动态网页未提取到有效正文",
        "TOOL_EMPTY_RESPONSE",
      );
    const metadata = object.safeParse(data.data.metadata).success
      ? (data.data.metadata as Record<string, unknown>)
      : {};
    const finalUrl = string(metadata.sourceURL) || url;
    await resolvePublicTarget(
      validateSourceUrl(finalUrl),
      undefined,
      options.signal,
    );
    const content = string(data.data.markdown);
    const raw = string(data.data.rawHtml) || content;
    const hash = createHash("sha256").update(raw).digest("hex");
    const directory = join(options.dataDir, "sources", hash.slice(0, 2));
    await mkdir(directory, { recursive: true });
    const rawPath = join(
      directory,
      `${hash}.${data.data.rawHtml ? "html" : "md"}`,
    );
    const temporary = `${rawPath}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, raw, { flag: "wx", signal: options.signal });
      options.signal?.throwIfAborted();
      await rename(temporary, rawPath);
    } finally {
      await unlink(temporary).catch(() => undefined);
    }
    return {
      url: finalUrl,
      title: string(metadata.title) || new URL(finalUrl).hostname,
      publisher: new URL(finalUrl).hostname,
      publishedAt: null,
      retrievedAt: new Date().toISOString(),
      content,
      contentHash: createHash("sha256").update(content).digest("hex"),
      kind: "web",
      rawPath,
      metadata: {
        extractionMethod: "firecrawl",
        requestedUrl: url,
        rawHash: hash,
        requestId,
        publicationDateCandidate:
          metadata.publishedTime ?? metadata.publishedDate ?? null,
        dateBasis: "unverified_provider_metadata",
        usage: { requests: 1 },
        rawRepresentation: data.data.rawHtml
          ? "rendered_html"
          : "provider_markdown",
      },
    };
  }
  private async sec(path: string, signal?: AbortSignal) {
    if (!this.credentials.secUserAgent)
      throw new ResearchProviderError(
        "请在研究工具设置中填写 SEC 请求身份与联系邮箱",
        "SEC_IDENTITY_REQUIRED",
        422,
      );
    await reserveSecSlot(signal);
    return this.request(
      `https://data.sec.gov/${path}`,
      {
        headers: {
          "User-Agent": this.credentials.secUserAgent,
          Accept: "application/json",
        },
      },
      signal,
    );
  }
  async filings(
    raw: { cik: string; asOf: string; forms?: string[]; limit?: number },
    signal?: AbortSignal,
  ) {
    const input = z
      .object({
        cik: z.string().regex(/^\d{1,10}$/),
        asOf: asOfSchema,
        forms: z.array(z.string().min(1).max(20)).max(20).optional(),
        limit: z.number().int().min(1).max(100).default(30),
      })
      .parse(raw);
    const cik = input.cik.padStart(10, "0");
    const cutoff = cutoffDetails(input.asOf);
    const { body } = await this.sec(`submissions/CIK${cik}.json`, signal);
    const filings = object.safeParse(body.filings);
    if (!filings.success)
      throw new ResearchProviderError(
        "SEC 披露记录格式无效",
        "TOOL_INVALID_RESPONSE",
      );
    const records: Array<Record<string, unknown>> = [];
    let excludedUncertainDates = 0;
    const append = (rawRows: unknown) => {
      const rows = object.safeParse(rawRows);
      if (!rows.success || !Array.isArray(rows.data.accessionNumber)) return;
      const columns = rows.data;
      for (let i = 0; i < (columns.accessionNumber as unknown[]).length; i++) {
        const at = (key: string) =>
          Array.isArray(columns[key]) ? columns[key][i] : undefined;
        const filed = string(at("filingDate")),
          form = string(at("form")),
          accession = string(at("accessionNumber")),
          primaryDocument = string(at("primaryDocument"));
        if (
          !/^\d{4}-\d{2}-\d{2}$/.test(filed) ||
          filed > cutoff.day ||
          (input.forms && !input.forms.includes(form)) ||
          !/^\d{10}-\d{2}-\d{6}$/.test(accession) ||
          !primaryDocument ||
          /[\\/]/.test(primaryDocument)
        )
          continue;
        const acceptance = z
          .string()
          .datetime({ offset: true })
          .safeParse(at("acceptanceDateTime"));
        const acceptedAt = acceptance.success ? date(acceptance.data) : null;
        if (acceptedAt && Date.parse(acceptedAt) > cutoff.instant) continue;
        if (!acceptedAt && filed === cutoff.day && cutoff.intraday) {
          excludedUncertainDates++;
          continue;
        }
        records.push({
          accession,
          acceptedAt,
          form,
          filed,
          period: string(at("reportDate")),
          primaryDocument,
          url: `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${accession.replaceAll("-", "")}/${encodeURIComponent(primaryDocument)}`,
        });
      }
    };
    append(filings.data.recent);
    let requests = 1;
    const archives = Array.isArray(filings.data.files)
      ? filings.data.files
      : [];
    let incomplete = false;
    for (const item of archives) {
      if (records.length >= input.limit) break;
      const archive = object.safeParse(item);
      if (!archive.success || string(archive.data.filingFrom) > cutoff.day)
        continue;
      const name = string(archive.data.name);
      if (!/^CIK\d{10}-submissions-\d+\.json$/.test(name)) continue;
      if (requests >= 9) {
        incomplete = true;
        break;
      }
      const next = await this.sec(`submissions/${name}`, signal);
      requests++;
      append(next.body);
    }
    records.sort((a, b) => string(b.filed).localeCompare(string(a.filed)));
    return {
      provider: "sec",
      cik,
      entityName: string(body.name),
      asOf: input.asOf,
      retrievedAt: new Date().toISOString(),
      sourceUrl: `https://data.sec.gov/submissions/CIK${cik}.json`,
      records: records.slice(0, input.limit),
      truncated: incomplete || records.length > input.limit,
      usage: { requests },
      dateBasis: "regulatory_filing_date",
      warnings: excludedUncertainDates
        ? [
            `${excludedUncertainDates} 份同日披露缺少准确公开时刻，未纳入本次精确截止查询。`,
          ]
        : [],
    };
  }
  async companyFacts(
    raw: { cik: string; asOf: string; concepts?: string[] },
    signal?: AbortSignal,
  ) {
    const input = z
      .object({
        cik: z.string().regex(/^\d{1,10}$/),
        asOf: asOfSchema,
        concepts: z.array(z.string().min(1).max(150)).min(1).max(30).optional(),
      })
      .parse(raw);
    const cik = input.cik.padStart(10, "0");
    const cutoff = cutoffDetails(input.asOf);
    const { body } = await this.sec(
      `api/xbrl/companyfacts/CIK${cik}.json`,
      signal,
    );
    const facts = object.safeParse(body.facts);
    if (!facts.success)
      throw new ResearchProviderError(
        "SEC 财务数据格式无效",
        "TOOL_INVALID_RESPONSE",
      );
    const values: Array<Record<string, unknown>> = [];
    let excludedUncertainDates = 0;
    const concepts: Array<{ concept: string; label: string }> = [];
    for (const [taxonomy, items] of Object.entries(facts.data)) {
      const parsedItems = object.safeParse(items);
      if (!parsedItems.success) continue;
      for (const [name, entry] of Object.entries(parsedItems.data)) {
        const fact = object.safeParse(entry);
        if (!fact.success) continue;
        const concept = `${taxonomy}:${name}`;
        concepts.push({ concept, label: string(fact.data.label) });
        if (
          !input.concepts ||
          !input.concepts.some(
            (selection) => selection === name || selection === concept,
          )
        )
          continue;
        const units = object.safeParse(fact.data.units);
        if (!units.success) continue;
        for (const [unit, rows] of Object.entries(units.data)) {
          if (!Array.isArray(rows)) continue;
          for (const row of rows) {
            const value = object.safeParse(row);
            if (!value.success) continue;
            const filed = string(value.data.filed);
            if (!/^\d{4}-\d{2}-\d{2}$/.test(filed) || filed > cutoff.day)
              continue;
            if (filed === cutoff.day && cutoff.intraday) {
              excludedUncertainDates++;
              continue;
            }
            values.push({
              concept,
              label: string(fact.data.label),
              unit,
              ...Object.fromEntries(
                [
                  "start",
                  "end",
                  "val",
                  "accn",
                  "form",
                  "filed",
                  "fy",
                  "fp",
                  "frame",
                ].map((key) => [key, value.data[key] ?? null]),
              ),
            });
          }
        }
      }
    }
    values.sort((a, b) => string(b.filed).localeCompare(string(a.filed)));
    return {
      provider: "sec",
      cik,
      entityName: string(body.entityName),
      asOf: input.asOf,
      retrievedAt: new Date().toISOString(),
      sourceUrl: `https://data.sec.gov/api/xbrl/companyfacts/CIK${cik}.json`,
      concepts: input.concepts ? undefined : concepts,
      values: values.slice(0, 2000),
      truncated: values.length > 2000,
      usage: { requests: 1 },
      warnings: [
        ...(excludedUncertainDates
          ? [
              `${excludedUncertainDates} 条同日指标缺少准确披露时刻，未纳入本次精确截止查询。`,
            ]
          : []),
        "保留不同披露与重述版本；比较前核对期间、单位、taxonomy concept 和 accession。SEC JSON 数值未承诺超出 JavaScript 安全整数范围时的精度。",
      ],
      dateBasis: "regulatory_filing_date",
    };
  }
}
