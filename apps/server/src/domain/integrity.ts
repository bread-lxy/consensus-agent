import { createHash } from "node:crypto";
import type {
  Claim,
  Evidence,
  ResearchBundle,
  ResearchTask,
} from "@consensus/contracts";
import MarkdownIt from "markdown-it";
import { DomainError } from "./errors.js";
import { resolutionDateSchema, timestampSchema } from "./schemas.js";

export function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
export function normalizeQuote(value: string): string {
  return value.normalize("NFKC").replace(/\s+/gu, " ").trim();
}
export function normalizeSubject(value: string): string {
  // Only normalize written form. Scope, metric, period and semantic equivalence
  // must be stated in the proposition and checked during independent review.
  return normalizeQuote(value);
}
export function normalizeActor(value: string): string {
  // Only spelling normalization is automatic. Identity aliases require an explicit, evidence-backed declaration.
  return value
    .normalize("NFKC")
    .trim()
    .replace(/\s+/gu, " ")
    .toLocaleLowerCase("en-US");
}
export function uniqueIds(ids: string[], label: string): void {
  if (new Set(ids).size !== ids.length)
    throw new DomainError("DUPLICATE_IDS", `${label}中存在重复 ID。`);
}
export function parseInstant(value: string, label: string): number {
  const parsed = timestampSchema.safeParse(value);
  if (!parsed.success)
    throw new DomainError(
      "INVALID_TIMESTAMP",
      `${label}必须是带时区的有效 ISO 日期时间。`,
    );
  return Date.parse(parsed.data);
}
export function resolutionInstant(value: string): number {
  const parsed = resolutionDateSchema.safeParse(value);
  if (!parsed.success)
    throw new DomainError("INVALID_RESOLUTION_DATE", "验证日期无效。");
  return Date.parse(
    parsed.data.length === 10 ? `${parsed.data}T23:59:59.999Z` : parsed.data,
  );
}
export function validateTaskTime(task: ResearchTask, now: Date): void {
  if (parseInstant(task.asOf, "研究截止时间") > now.getTime()) {
    throw new DomainError("FUTURE_AS_OF", "研究截止时间不能位于未来。");
  }
}
export function validateEvidence(
  evidence: Evidence,
  task: ResearchTask,
  now: Date,
  requireKnownDate = false,
): void {
  if (evidence.taskId !== task.id)
    throw new DomainError("CROSS_TASK_EVIDENCE", "证据不属于当前研究任务。", {
      evidenceIds: [evidence.id],
    });
  let url: URL;
  try {
    url = new URL(evidence.url);
  } catch {
    throw new DomainError("INVALID_SOURCE_URL", "证据 URL 无效。", {
      evidenceIds: [evidence.id],
    });
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password
  ) {
    throw new DomainError(
      "INVALID_SOURCE_URL",
      "证据必须使用不含凭据的 HTTP(S) URL。",
      { evidenceIds: [evidence.id] },
    );
  }
  if (
    !evidence.publisher.trim() ||
    !evidence.sourceGroup.trim() ||
    !evidence.title.trim() ||
    !evidence.content.trim()
  ) {
    throw new DomainError(
      "MISSING_SOURCE_IDENTITY",
      "证据缺少出版者、来源分组、标题或原文。",
      { evidenceIds: [evidence.id] },
    );
  }
  if (
    evidence.contentHash.replace(/^sha256:/, "").toLowerCase() !==
    sha256(evidence.content)
  ) {
    throw new DomainError(
      "CONTENT_HASH_MISMATCH",
      "证据原文与保存的 SHA-256 不一致。",
      { evidenceIds: [evidence.id] },
    );
  }
  const retrieved = parseInstant(evidence.retrievedAt, "证据获取时间");
  if (retrieved > now.getTime())
    throw new DomainError("FUTURE_RETRIEVAL", "证据获取时间位于未来。", {
      evidenceIds: [evidence.id],
    });
  if (evidence.publishedAt === null) {
    if (requireKnownDate)
      throw new DomainError(
        "UNKNOWN_PUBLICATION_DATE",
        "冻结共识样本需要可核查的发布时间。",
        { evidenceIds: [evidence.id] },
      );
    return;
  }
  const published = parseInstant(evidence.publishedAt, "证据发布时间");
  if (published > parseInstant(task.asOf, "研究截止时间"))
    throw new DomainError(
      "POST_CUTOFF_EVIDENCE",
      "证据发布晚于研究截止时间。",
      { evidenceIds: [evidence.id] },
    );
  if (published > retrieved)
    throw new DomainError(
      "INVALID_SOURCE_CHRONOLOGY",
      "证据发布时间晚于获取时间。",
      { evidenceIds: [evidence.id] },
    );
}
export function getEvidence(
  ids: string[],
  bundle: ResearchBundle,
  now: Date,
  requireKnownDate = false,
): Evidence[] {
  uniqueIds(ids, "证据列表");
  return ids.map((id) => {
    const evidence = bundle.evidence.find((item) => item.id === id);
    if (!evidence)
      throw new DomainError(
        "EVIDENCE_NOT_FOUND",
        "引用的证据不存在或不属于当前任务。",
        { evidenceIds: [id] },
      );
    validateEvidence(evidence, bundle.task, now, requireKnownDate);
    return evidence;
  });
}
export function validateClaim(
  claim: Pick<Claim, "evidenceIds" | "quote">,
  bundle: ResearchBundle,
  now: Date,
): void {
  const evidence = getEvidence(claim.evidenceIds, bundle, now);
  const quote = normalizeQuote(claim.quote);
  if (quote.length < 8)
    throw new DomainError(
      "QUOTE_TOO_SHORT",
      "引文需要保留足够上下文，至少八个字符。",
    );
  for (const item of evidence) {
    if (!normalizeQuote(item.content).includes(quote)) {
      throw new DomainError(
        "UNSUPPORTED_QUOTE",
        "引文未在所引用证据原文中出现。不同原文引文应分别建立论断记录。",
        { evidenceIds: [item.id] },
      );
    }
  }
}
const markdownParser = new MarkdownIt({ html: true, linkify: false });
export function citationText(markdown: string): string {
  // Preserve inline text across emphasis and links, but separate block boundaries.
  const visible = (tokens: ReturnType<typeof markdownParser.parse>): string =>
    tokens
      .map((token) => {
        if (
          [
            "code_inline",
            "code_block",
            "fence",
            "image",
            "html_block",
            "html_inline",
          ].includes(token.type)
        )
          return "";
        if (token.type === "text") return token.content;
        if (["softbreak", "hardbreak"].includes(token.type)) return "\n";
        if (token.children) return visible(token.children);
        return token.block && token.nesting === -1 ? "\n" : "";
      })
      .join("");
  return visible(markdownParser.parse(markdown, {}));
}

export interface CitationValidation {
  evidenceIds: string[];
  malformed: string[];
  unknown: string[];
}
export function inspectReportCitations(
  markdown: string,
  evidence: Evidence[],
): CitationValidation {
  const known = new Set(evidence.map((item) => item.id.toLowerCase()));
  const prose = citationText(markdown);
  const matched = [...prose.matchAll(/\[evidence:([^\]\r\n]*)\]/giu)];
  const uuid =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const valid = matched
    .filter((item) => uuid.test(item[1] ?? ""))
    .map((item) => item[1]!.toLowerCase());
  const malformed = matched
    .filter((item) => !uuid.test(item[1] ?? ""))
    .map((item) => item[0]);
  // Also catch unterminated tags; a malformed tag must not disappear from the validator.
  const openings = [...prose.matchAll(/\[evidence:/giu)].length;
  if (openings !== matched.length)
    malformed.push("未闭合的 [evidence: 引用标签");
  return {
    evidenceIds: [...new Set(valid)],
    malformed,
    unknown: [...new Set(valid.filter((id) => !known.has(id)))],
  };
}
export function assertReportCitations(
  markdown: string,
  evidence: Evidence[],
): CitationValidation {
  const result = inspectReportCitations(markdown, evidence);
  if (result.malformed.length || result.unknown.length)
    throw new DomainError(
      "INVALID_REPORT_CITATIONS",
      "报告包含格式错误或不存在的证据引用。",
      { malformed: result.malformed, evidenceIds: result.unknown },
    );
  return result;
}
// Research-time evidence and later outcome evidence have different admission dates.
export function collectResearchEvidenceIds(
  bundle: ResearchBundle,
): Set<string> {
  return new Set([
    ...bundle.claims.flatMap((claim) => claim.evidenceIds),
    ...bundle.consensus.flatMap((snapshot) => snapshot.evidenceIds),
    ...bundle.hypotheses.flatMap((hypothesis) => [
      ...hypothesis.evidenceIds,
      ...hypothesis.counterEvidenceIds,
    ]),
    ...inspectReportCitations(bundle.task.reportMarkdown, bundle.evidence)
      .evidenceIds,
    ...(bundle.criteria ?? []).flatMap((frozen) =>
      frozen.criteria.flatMap((criterion) => criterion.evidenceIds ?? []),
    ),
  ]);
}
function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, stableValue(v)]),
    );
  return value;
}
export function contextHash(bundle: ResearchBundle): string {
  const sorted = <T extends { id: string }>(items: T[]) =>
    [...items].sort((a, b) => a.id.localeCompare(b.id));
  return sha256(
    JSON.stringify(
      stableValue({
        task: {
          id: bundle.task.id,
          question: bundle.task.question,
          asOf: bundle.task.asOf,
          revision: bundle.task.revision,
          reportMarkdown: bundle.task.reportMarkdown,
        },
        evidence: sorted(bundle.evidence),
        claims: sorted(bundle.claims),
        consensus: sorted(bundle.consensus),
        hypotheses: sorted(bundle.hypotheses),
        criteria: sorted(bundle.criteria ?? []),
      }),
    ),
  );
}
