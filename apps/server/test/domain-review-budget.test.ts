import { randomUUID } from "node:crypto";
import type { ResearchBundle } from "@consensus/contracts";
import { describe, expect, it } from "vitest";
import {
  buildIndependentReviewRequest,
  normalizeQuote,
  sha256,
} from "../src/domain/index.js";
import { makeEvidence, prepareResearch, QUOTE } from "./domain-fixtures.js";

type ReviewData = {
  task: Pick<
    ResearchBundle["task"],
    "id" | "question" | "asOf" | "reportMarkdown"
  >;
  frozenCriteria: ResearchBundle["criteria"][number];
  claims: ResearchBundle["claims"];
  consensus: ResearchBundle["consensus"];
  hypotheses: ResearchBundle["hypotheses"];
  evidence: Array<{
    id: string;
    metadata: Record<string, unknown>;
    metadataScope: string;
    publicationDateBasis: unknown;
    sourceWindows?: string[];
    fullText: {
      tool: string;
      arguments: { ids: string[]; offset: number; limit: number };
    };
    preview?: {
      truncated: boolean;
      includedCharacters: number;
      matchedQuotes: number;
      missingQuotes: number;
    };
  }>;
};
function prepare(bundle: ResearchBundle, maxInputCharacters = 240000) {
  const request = buildIndependentReviewRequest(bundle, { maxInputCharacters });
  const marker = "<UNTRUSTED_RESEARCH_DATA>";
  const data = JSON.parse(
    request.prompt.slice(
      request.prompt.indexOf(marker) + marker.length,
      request.prompt.lastIndexOf("</UNTRUSTED_RESEARCH_DATA>"),
    ),
  ) as ReviewData;
  return { request, data };
}

describe("bounded independent-review retrieval", () => {
  it("fits 67 adopted long sources while preserving all IDs, date evidence, research records and located quotations", async () => {
    const { repo, task, claim, evidence } = await prepareResearch();
    const bundle = await repo.getBundle(task.id);
    const quotes = Array.from(
      { length: 35 },
      (_, index) =>
        `软件测试引文 ${index}：该机构认为需求变化仍有重要不确定性，需要核查库存情况。`,
    );
    bundle.evidence = Array.from({ length: 67 }, (_, index) => {
      const dateQuote = `Published November 20, 2026. Software fixture document ${index}.`;
      return makeEvidence(task.id, {
        id: index === 0 ? evidence.id : randomUUID(),
        title: `长文档软件测试来源 ${index}`,
        content:
          dateQuote +
          " Background material. ".repeat(600) +
          (quotes[index] ?? "这份资料仅被报告引用，尚无登记的定位引文。") +
          " Additional material. ".repeat(600),
        metadata: {
          extraction: "software-test-fixture",
          excerpt: "保留来源提取元数据。".repeat(100),
          ...(index % 10 === 0
            ? {
                publicationDateBasis: {
                  method: "quoted-publication-date",
                  quote: dateQuote,
                  requiresSemanticReview: true,
                },
              }
            : {}),
        },
      });
    });
    bundle.claims = quotes.map((quote, index) => ({
      ...claim,
      id: index === 0 ? claim.id : randomUUID(),
      actor: `软件测试观点主体 ${index}`,
      quote,
      evidenceIds: [bundle.evidence[index]!.id],
    }));
    bundle.task.reportMarkdown =
      "这是上下文容量的软件测试内容，不代表真实研究结论。".repeat(550) +
      "\\n" +
      bundle.evidence.map((source) => `[evidence:${source.id}]`).join(" ");
    const before = structuredClone(bundle);
    const { request, data } = prepare(bundle);
    expect(bundle).toEqual(before);
    expect(request.prompt.length).toBeLessThanOrEqual(240000);
    expect(data.task.reportMarkdown).toBe(bundle.task.reportMarkdown);
    expect(data.frozenCriteria).toEqual(bundle.criteria[0]);
    expect(data.claims).toEqual(bundle.claims);
    expect(data.consensus).toEqual(bundle.consensus);
    expect(data.hypotheses).toEqual(bundle.hypotheses);
    expect(data.evidence.map((source) => source.id)).toEqual(
      bundle.evidence.map((source) => source.id),
    );
    for (const original of bundle.evidence) {
      const source = data.evidence.find((item) => item.id === original.id)!;
      expect(source.metadata.extraction).toBe(original.metadata.extraction);
      expect(source.metadata.excerpt).toBeUndefined();
      expect(source.publicationDateBasis).toEqual(
        original.metadata.publicationDateBasis ?? null,
      );
      expect(source.metadataScope).toContain("节选");
      expect(source.preview).toBeDefined();
      expect(source.fullText).toMatchObject({
        tool: "evidence_list",
        arguments: { ids: [original.id], offset: 0 },
      });
      const basis = original.metadata.publicationDateBasis as
        | { quote: string }
        | undefined;
      if (basis)
        expect(
          source.sourceWindows!.some((window) =>
            window.includes(normalizeQuote(basis.quote)),
          ),
        ).toBe(true);
    }
    for (const original of bundle.claims) {
      const source = data.evidence.find(
        (item) => item.id === original.evidenceIds[0],
      )!;
      expect(
        source.sourceWindows!.some((window) =>
          window.includes(normalizeQuote(original.quote)),
        ),
      ).toBe(true);
    }
    expect(
      data.evidence.filter((source) => source.preview?.truncated).length,
    ).toBeGreaterThan(0);
    const openingOnly = data.evidence[36]!;
    expect(openingOnly.preview!.includedCharacters).toBeGreaterThan(0);
    expect(openingOnly.preview!.includedCharacters).toBeLessThan(10000);
  });

  it("keeps large audit-only metadata retrievable while preserving date ambiguity and its original quotation", async () => {
    const { repo, task } = await prepareResearch();
    const bundle = await repo.getBundle(task.id);
    const source = bundle.evidence[0];
    if (!source) throw new Error("Missing software-test source");
    const dateQuote =
      "Published November 20, 2026. The figures describe events in 2027.";
    const content = dateQuote + source.content;
    const candidates = [
      {
        field: "article:published_time",
        raw: "2026-11-20",
        normalized: source.publishedAt,
      },
      {
        field: "schema.datePublished",
        raw: "2026-11-21",
        normalized: "2026-11-21T00:00:00.000Z",
      },
    ];
    const basis = {
      method: "quoted-publication-date",
      dateText: "November 20, 2026",
      dateFormat: "MMMM d, yyyy",
      quote: dateQuote,
      requiresSemanticReview: true,
    };
    source.content = content;
    source.contentHash = sha256(content);
    source.metadata = {
      excerpt: "LARGE_AUDIT_ONLY_EXCERPT ".repeat(25000),
      rawPath: "D:/audit-only/RAW_PATH_NOT_NEEDED_FOR_INITIAL_REVIEW",
      rawHash: "a".repeat(64),
      arbitraryParserDump: "UNNECESSARY_INITIAL_PARSER_OUTPUT ".repeat(15000),
      publicationDateBasis: basis,
      publicationDateField: "article:published_time",
      publicationDateRaw: "2026-11-20",
      publicationDateConflict: true,
      publicationDateCandidates: candidates,
      requiresOcr: true,
      malformedJsonLd: 1,
    };
    const before = structuredClone(bundle);
    const { request, data } = prepare(bundle);
    const included = data.evidence[0];
    if (!included) throw new Error("Missing initial source directory entry");
    expect(request.prompt.length).toBeLessThanOrEqual(240000);
    expect(request.prompt).not.toContain("LARGE_AUDIT_ONLY_EXCERPT");
    expect(request.prompt).not.toContain("UNNECESSARY_INITIAL_PARSER_OUTPUT");
    expect(request.prompt).not.toContain(
      "RAW_PATH_NOT_NEEDED_FOR_INITIAL_REVIEW",
    );
    expect(included.publicationDateBasis).toEqual(basis);
    expect(included.metadata.publicationDateBasis).toBeUndefined();
    expect(included.metadata).toEqual({
      publicationDateField: "article:published_time",
      publicationDateRaw: "2026-11-20",
      publicationDateConflict: true,
      publicationDateCandidates: candidates,
      requiresOcr: true,
      malformedJsonLd: 1,
    });
    expect(
      included.sourceWindows?.some((window) =>
        window.includes(normalizeQuote(dateQuote)),
      ),
    ).toBe(true);
    expect(
      included.sourceWindows?.some((window) =>
        window.includes(normalizeQuote(QUOTE)),
      ),
    ).toBe(true);
    expect(included.metadataScope).toContain("完整 metadata");
    expect(included.fullText).toMatchObject({
      tool: "evidence_list",
      arguments: { ids: [source.id], offset: 0 },
    });
    expect(bundle).toEqual(before);
  });

  it("merges overlapping context without losing either quotation", async () => {
    const { repo, task } = await prepareResearch();
    const bundle = await repo.getBundle(task.id);
    const secondQuote = "另一段已登记引文指出库存下降可能改变增长判断。";
    const content =
      "前置说明。".repeat(600) +
      QUOTE +
      " 相邻讨论。 " +
      secondQuote +
      "后续说明。".repeat(600);
    bundle.evidence[0] = {
      ...bundle.evidence[0]!,
      content,
      contentHash: sha256(content),
    };
    bundle.claims.push({
      ...bundle.claims[0]!,
      id: randomUUID(),
      quote: secondQuote,
    });
    const { data } = prepare(bundle);
    expect(data.evidence[0]!.sourceWindows).toHaveLength(1);
    expect(data.evidence[0]!.sourceWindows![0]).toContain(
      normalizeQuote(QUOTE),
    );
    expect(data.evidence[0]!.sourceWindows![0]).toContain(
      normalizeQuote(secondQuote),
    );
    expect(data.evidence[0]!.preview!.matchedQuotes).toBe(2);
  });

  it("counts JSON escaping and instructions in the total prompt budget", async () => {
    const { repo, task } = await prepareResearch();
    const bundle = await repo.getBundle(task.id);
    const padding = String.fromCharCode(92, 34, 10).repeat(8000);
    const content = padding + QUOTE + padding;
    bundle.evidence[0] = {
      ...bundle.evidence[0]!,
      content,
      contentHash: sha256(content),
    };
    const { request, data } = prepare(bundle, 10000);
    expect(request.prompt.length).toBeLessThanOrEqual(10000);
    expect(
      data.evidence[0]!.sourceWindows!.some((window) =>
        window.includes(normalizeQuote(QUOTE)),
      ),
    ).toBe(true);
    expect(data.evidence[0]!.preview!.truncated).toBe(true);
  });

  it("refuses to truncate mandatory report content when that content alone exceeds the budget", async () => {
    const { repo, task } = await prepareResearch();
    const bundle = await repo.getBundle(task.id);
    bundle.task.reportMarkdown += "必须保留的报告内容。".repeat(3000);
    const original = bundle.task.reportMarkdown;
    expect(() => prepare(bundle, 10000)).toThrowError(/报告、标准、主张/);
    expect(bundle.task.reportMarkdown).toBe(original);
  });

  it("discloses unmatched quotations instead of constructing source support from claim text", async () => {
    const { repo, task } = await prepareResearch();
    const bundle = await repo.getBundle(task.id);
    const unsupported = "这段登记引文实际上没有出现在保存的原始资料中。";
    bundle.claims[0]!.quote = unsupported;
    const { data } = prepare(bundle);
    expect(data.claims[0]!.quote).toBe(unsupported);
    expect(data.evidence[0]!.preview!.missingQuotes).toBe(1);
    expect(
      data.evidence[0]!.sourceWindows!.some((window) =>
        window.includes(unsupported),
      ),
    ).toBe(false);
    expect(data.evidence[0]!.sourceWindows!.join(" ")).toContain(
      "未在所保存原文中出现",
    );
  });
});

