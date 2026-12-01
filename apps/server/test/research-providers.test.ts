import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("../src/sources/index.js", async (load) => {
  const original = await load<typeof import("../src/sources/index.js")>();
  return {
    ...original,
    fetchSource: vi.fn(),
    resolvePublicTarget: vi.fn(async (url: unknown) => ({
      url: original.validateSourceUrl(String(url)),
      addresses: [{ address: "93.184.216.34", family: 4 }],
    })),
  };
});

import { ResearchNotebook } from "../src/domain/research.js";
import { ResearchProviders } from "../src/research-providers.js";
import { fetchSource, SourceError } from "../src/sources/index.js";
import {
  ExecutionLimits,
  type ResearchCredentials,
} from "../src/tool-settings.js";
import { MemoryRepository, makeTask, NOW } from "./domain-fixtures.js";

const credentials: ResearchCredentials = {
  providers: {
    tavily: { enabled: true, apiKey: "secret-tavily" },
    exa: { enabled: true, apiKey: "secret-exa" },
    firecrawl: { enabled: false },
  },
  secUserAgent: "Research research@example.org",
  doclingEnabled: false,
  limits: ExecutionLimits.parse({}),
};
const json = (value: unknown) =>
  new Response(JSON.stringify(value), {
    headers: {
      "content-type": "application/json",
      "x-request-id": "request-123",
    },
  });
describe("research provider adapters", () => {
  it("discovers sources using Tavily and treats dates as unverified estimates", async () => {
    const fetch = vi.fn().mockResolvedValue(
      json({
        results: [
          {
            url: "https://www.sec.gov/report",
            title: "Report",
            content: "Discovery snippet",
            published_date: "2025-11-01",
          },
        ],
        usage: { credits: 2 },
      }),
    );
    const result = await new ResearchProviders(credentials, { fetch }).search({
      query: "公司财报",
      language: "zh",
      endDate: "2025-12-31",
      domains: ["sec.gov"],
    });
    expect(fetch.mock.calls[0]![0]).toBe("https://api.tavily.com/search");
    const init = fetch.mock.calls[0]![1] as RequestInit;
    expect(JSON.parse(String(init.body))).toMatchObject({
      include_answer: false,
      language: "zh",
      end_date: "2025-12-31",
      include_domains: ["sec.gov"],
    });
    expect(result.results[0]).toMatchObject({
      dateBasis: "provider_estimate",
      publishedAt: "2025-11-01T00:00:00.000Z",
    });
    expect(result.usage).toEqual({ requests: 1, credits: 2 });
    expect(result.requestId).toBe("request-123");
    expect(result.warnings[0]).toContain("不能代替");
  });
  it("uses Exa only when explicitly selected and preserves usage", async () => {
    const fetch = vi.fn().mockResolvedValue(
      json({
        results: [
          {
            url: "https://example.org/report",
            title: "Report",
            highlights: ["One", "Two"],
          },
        ],
        costDollars: { total: 0.007 },
      }),
    );
    const result = await new ResearchProviders(credentials, { fetch }).search({
      provider: "exa",
      query: "industry report",
      language: "zh",
    });
    expect(fetch.mock.calls[0]![0]).toBe("https://api.exa.ai/search");
    expect(result.results[0]?.snippet).toBe("One\nTwo");
    expect(result.results[0]?.dateBasis).toBe("unknown");
    expect(result.usage.costUsd).toBe(0.007);
    expect(result.warnings).toHaveLength(2);
  });
  it("rejects impossible dates and excludes unsafe discovered URLs", async () => {
    const fetch = vi.fn().mockResolvedValue(
      json({
        results: [
          { url: "file:///etc/passwd" },
          { url: "https://example.org/report" },
        ],
      }),
    );
    const provider = new ResearchProviders(credentials, { fetch });
    await expect(
      provider.search({ query: "report", endDate: "2025-02-30" }),
    ).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
    const result = await provider.search({ query: "report" });
    expect(result.results).toHaveLength(1);
    expect(result.warnings.some((v) => v.includes("无效来源"))).toBe(true);
  });
  it("never exposes echoed credentials from HTTP or transport errors", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(new Response("secret-tavily", { status: 401 }));
    const provider = new ResearchProviders(credentials, { fetch });
    await expect(provider.search({ query: "report" })).rejects.toThrow(
      "认证失败",
    );
    fetch.mockRejectedValue(new Error("secret-tavily request body"));
    await expect(provider.search({ query: "report" })).rejects.toThrow(
      "研究工具连接失败",
    );
  });
  it("retains rate limit timing without an automatic additional charge", async () => {
    const fetch = vi.fn().mockResolvedValue(
      new Response("rate limit", {
        status: 429,
        headers: { "retry-after": "90" },
      }),
    );
    await expect(
      new ResearchProviders(credentials, { fetch }).search({ query: "report" }),
    ).rejects.toMatchObject({ code: "TOOL_RATE_LIMIT", retryAfter: "90" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("stops before network access when cancelled or not configured", async () => {
    const fetch = vi.fn();
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    await expect(
      new ResearchProviders(credentials, { fetch }).search(
        { query: "report" },
        controller.signal,
      ),
    ).rejects.toThrow("cancelled");
    await expect(
      new ResearchProviders(
        {
          ...credentials,
          providers: { ...credentials.providers, tavily: { enabled: false } },
        },
        { fetch },
      ).search({ query: "report" }),
    ).rejects.toMatchObject({ code: "TOOL_NOT_CONFIGURED" });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("reads earlier SEC archive records and filters post-cutoff disclosures", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        json({
          name: "Company",
          filings: {
            recent: {
              accessionNumber: ["0000000001-26-000001"],
              filingDate: ["2026-01-01"],
              form: ["10-K"],
              primaryDocument: ["report.htm"],
            },
            files: [
              {
                name: "CIK0000000001-submissions-001.json",
                filingFrom: "2024-01-01",
              },
            ],
          },
        }),
      )
      .mockResolvedValueOnce(
        json({
          accessionNumber: ["0000000001-24-000001"],
          filingDate: ["2024-01-03"],
          form: ["10-K"],
          primaryDocument: ["report.htm"],
          reportDate: ["2023-12-31"],
        }),
      );
    const result = await new ResearchProviders(credentials, { fetch }).filings({
      cik: "1",
      asOf: "2024-12-31",
    });
    expect(result.records).toHaveLength(1);
    expect(result.records[0]).toMatchObject({
      accession: "0000000001-24-000001",
      filed: "2024-01-03",
      period: "2023-12-31",
    });
    expect(result.usage.requests).toBe(2);
    expect(result.sourceUrl).toBe(
      "https://data.sec.gov/submissions/CIK0000000001.json",
    );
  });
  it("honors the precise cutoff and Eastern filing dates without assuming missing timestamps", async () => {
    const response = json({
      filings: {
        recent: {
          accessionNumber: [
            "0000000001-24-000001",
            "0000000001-24-000002",
            "0000000001-24-000003",
            "0000000001-24-000004",
          ],
          filingDate: ["2024-02-01", "2024-02-01", "2024-02-01", "2024-01-31"],
          acceptanceDateTime: [
            "2024-02-02T00:30:00Z",
            "2024-02-02T02:00:00Z",
            null,
            null,
          ],
          form: ["10-K", "10-K", "10-K", "10-K"],
          primaryDocument: ["a.htm", "b.htm", "c.htm", "d.htm"],
        },
      },
    });
    const fetch = vi
      .fn()
      .mockImplementation(() => Promise.resolve(response.clone()));
    const provider = new ResearchProviders(credentials, { fetch });
    const result = await provider.filings({
      cik: "1",
      asOf: "2024-02-02T01:00:00Z",
    });
    expect(result.records.map((row) => row.accession)).toEqual([
      "0000000001-24-000001",
      "0000000001-24-000004",
    ]);
    expect(result.records[0]?.acceptedAt).toBe("2024-02-02T00:30:00.000Z");
    expect(result.warnings[0]).toContain("1 份同日披露");
    const wholeDate = await provider.filings({ cik: "1", asOf: "2024-02-01" });
    expect(wholeDate.records).toHaveLength(4);
  });
  it("excludes same Eastern day company facts when no public timestamp proves the cutoff", async () => {
    const fetch = vi.fn().mockResolvedValue(
      json({
        facts: {
          "us-gaap": {
            Revenues: {
              label: "Revenue",
              units: {
                USD: [
                  { val: 10, filed: "2024-01-31", accn: "old", form: "10-K" },
                  {
                    val: 12,
                    filed: "2024-02-01",
                    accn: "same-day",
                    form: "10-K",
                  },
                ],
              },
            },
          },
        },
      }),
    );
    const result = await new ResearchProviders(credentials, {
      fetch,
    }).companyFacts({
      cik: "1",
      asOf: "2024-02-02T01:00:00Z",
      concepts: ["us-gaap:Revenues"],
    });
    expect(result.values.map((row) => row.accn)).toEqual(["old"]);
    expect(result.warnings[0]).toContain("1 条同日指标");
  });
  it("keeps units and historical revisions without using later company facts", async () => {
    const fetch = vi.fn().mockImplementation(() =>
      Promise.resolve(
        json({
          entityName: "Company",
          facts: {
            "us-gaap": {
              Revenues: {
                label: "Revenue",
                units: {
                  USD: [
                    {
                      val: 10,
                      start: "2023-01-01",
                      end: "2023-12-31",
                      filed: "2024-02-01",
                      accn: "old",
                      form: "10-K",
                    },
                    {
                      val: 12,
                      filed: "2025-02-01",
                      accn: "restated",
                      form: "10-K",
                    },
                  ],
                },
              },
            },
          },
        }),
      ),
    );
    const provider = new ResearchProviders(credentials, { fetch });
    const result = await provider.companyFacts({
      cik: "1",
      asOf: "2024-12-31",
      concepts: ["us-gaap:Revenues"],
    });
    expect(result.values).toHaveLength(1);
    expect(result.values[0]).toMatchObject({
      concept: "us-gaap:Revenues",
      unit: "USD",
      val: 10,
      accn: "old",
      end: "2023-12-31",
    });
    const directory = await provider.companyFacts({
      cik: "1",
      asOf: "2024-12-31",
    });
    expect(directory.values).toEqual([]);
    expect(directory.concepts).toEqual([
      { concept: "us-gaap:Revenues", label: "Revenue" },
    ]);
  });
  it("renders incomplete public pages while keeping provider dates unverified", async () => {
    vi.mocked(fetchSource).mockResolvedValue({
      content: "Loading",
      kind: "web",
    } as Awaited<ReturnType<typeof fetchSource>>);
    const fetch = vi.fn().mockResolvedValue(
      json({
        success: true,
        data: {
          markdown: "Rendered report content",
          rawHtml: "<article>Rendered report content</article>",
          metadata: {
            sourceURL: "https://example.org/report",
            title: "Report",
            publishedTime: "2024-01-01",
          },
        },
      }),
    );
    const base = resolve(".cache/research-provider-tests");
    await mkdir(base, { recursive: true });
    const dataDir = await mkdtemp(join(base, "render-"));
    if (dirname(resolve(dataDir)) !== base)
      throw new Error("Unsafe cleanup path");
    try {
      const document = await new ResearchProviders(
        {
          ...credentials,
          providers: {
            ...credentials.providers,
            firecrawl: { enabled: true, apiKey: "render-key" },
          },
        },
        { fetch },
      ).fetch("https://example.org/report", { dataDir });
      expect(document.publishedAt).toBeNull();
      expect(document.metadata).toMatchObject({
        extractionMethod: "firecrawl",
        publicationDateCandidate: "2024-01-01",
        rawRepresentation: "rendered_html",
      });
      expect(await readFile(document.rawPath, "utf8")).toBe(
        "<article>Rendered report content</article>",
      );
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
  it("never forwards a forbidden redirect target to Firecrawl", async () => {
    vi.mocked(fetchSource).mockRejectedValue(
      new SourceError("private redirect", "UNSAFE_HOST"),
    );
    const fetch = vi.fn();
    await expect(
      new ResearchProviders(
        {
          ...credentials,
          providers: {
            ...credentials.providers,
            firecrawl: { enabled: true, apiKey: "render-key" },
          },
        },
        { fetch },
      ).fetch("https://example.org/report", {
        dataDir: resolve(".cache/research-provider-tests"),
      }),
    ).rejects.toMatchObject({ code: "UNSAFE_HOST" });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("persists the complete provider response without losing rank or date qualification", async () => {
    const fetch = vi.fn().mockResolvedValue(
      json({
        results: [
          {
            url: "https://example.org/report",
            title: "Report",
            content: "a".repeat(12000),
            published_date: "2025-01-01",
          },
        ],
      }),
    );
    const response = await new ResearchProviders(credentials, { fetch }).search(
      { query: "industry report" },
    );
    const repo = new MemoryRepository();
    const task = makeTask(repo);
    const notebook = new ResearchNotebook(repo, { now: () => NOW });
    await notebook.saveSamplingPlan(task.id, {
      objective: "Industry evidence",
      propositions: ["Demand growth"],
      actorTypes: ["Companies"],
      regions: ["Global"],
      period: "2025",
      sourceTypes: ["Filings"],
      inclusionRules: ["Original source"],
      exclusionRules: [],
    });
    const saved = await notebook.recordSearch(task.id, {
      ...response,
      requestId: null,
      purpose: "sampling",
      filters: {},
      status: "succeeded",
    });
    expect(saved.results[0]).toEqual(response.results[0]);
    expect(saved.results[0]?.snippet).toHaveLength(12000);
    expect(saved.searchedAt).toBe(response.searchedAt);
    expect(saved.requestId).toBeNull();
    expect(saved.warnings).toEqual(response.warnings);
  });
});
