import type { ResearchBundle } from "@consensus/contracts";
import { describe, expect, it } from "vitest";
import {
  buildIndependentReviewRequest,
  normalizeQuote,
} from "../src/domain/index.js";
import {
  claimInput,
  makeEvidence,
  prepareResearch,
  QUOTE,
} from "./domain-fixtures.js";

function reviewEvidence(bundle: ResearchBundle) {
  const request = buildIndependentReviewRequest(bundle);
  const raw = request.prompt
    .split("<UNTRUSTED_RESEARCH_DATA>")[1]!
    .split("</UNTRUSTED_RESEARCH_DATA>")[0]!;
  return {
    request,
    evidence: (
      JSON.parse(raw) as {
        evidence: Array<{
          id: string;
          sourceWindows?: string[];
          scope: string;
          exclusionReasons?: string[];
          usedInResearch: boolean;
          usedInOutcome: boolean;
        }>;
      }
    ).evidence,
  };
}

describe("research-time source admission", () => {
  it("preserves unused undated and post-cutoff documents without lowering research scores", async () => {
    const { repo, service, task } = await prepareResearch();
    const before = await service.assess(task.id);
    const undated = makeEvidence(task.id, { publishedAt: null });
    const later = makeEvidence(task.id, {
      publishedAt: "2026-11-27T01:00:00.000Z",
    });
    await repo.saveEntity("evidence", undated);
    await repo.saveEntity("evidence", later);
    const after = await service.assess(task.id);
    expect(after.passed).toBe(true);
    expect(after.dimensions.map((d) => d.score)).toEqual(
      before.dimensions.map((d) => d.score),
    );
    expect(
      after.findings.filter((f) => f.evidenceIds.includes(undated.id)),
    ).toEqual([
      expect.objectContaining({
        code: "UNKNOWN_PUBLICATION_DATE",
        severity: "info",
      }),
    ]);
    expect(
      after.findings.filter((f) => f.evidenceIds.includes(later.id)),
    ).toEqual([
      expect.objectContaining({
        code: "ARCHIVED_POST_CUTOFF_SOURCE",
        severity: "info",
      }),
    ]);
    expect((await repo.getBundle(task.id)).evidence).toHaveLength(3);
    await expect(
      service.addClaim(task.id, claimInput(later.id)),
    ).rejects.toMatchObject({ code: "POST_CUTOFF_EVIDENCE" });
    await expect(
      service.saveReport(
        task.id,
        `这段报告试图使用截止时间以后才发布的材料解释当时已知的市场观点。[evidence:${later.id}]`,
      ),
    ).rejects.toMatchObject({ code: "POST_CUTOFF_EVIDENCE" });
  });

  it.each([
    ["CONTENT_HASH_MISMATCH", { contentHash: "0".repeat(64) }],
    ["FUTURE_RETRIEVAL", { retrievedAt: "2026-11-28T00:00:00.000Z" }],
    ["POST_CUTOFF_EVIDENCE", { publishedAt: "2026-11-28T00:00:00.000Z" }],
    ["MISSING_SOURCE_IDENTITY", { publisher: "" }],
  ])("still audits unused documents for %s", async (code, patch) => {
    const { repo, service, task } = await prepareResearch();
    const source = { ...makeEvidence(task.id), ...patch };
    await repo.saveEntity("evidence", source);
    const result = await service.assess(task.id);
    expect(result.passed).toBe(false);
    expect(result.findings).toContainEqual(
      expect.objectContaining({
        code,
        severity: "error",
        evidenceIds: [source.id],
      }),
    );
  });

  it.each([
    ["UNKNOWN_PUBLICATION_DATE", null],
    ["POST_CUTOFF_EVIDENCE", "2026-11-27T01:00:00.000Z"],
  ])("checks criterion-only evidence for %s", async (code, publishedAt) => {
    const { repo, service, task } = await prepareResearch();
    const source = makeEvidence(task.id, { publishedAt });
    await repo.saveEntity("evidence", source);
    const frozen = (await repo.getBundle(task.id)).criteria[0]!;
    // Simulate persisted state that an assessor must validate, including writes outside the service.
    await repo.saveEntity("criteria", {
      ...frozen,
      criteria: frozen.criteria.map((criterion, index) =>
        index === 0 ? { ...criterion, evidenceIds: [source.id] } : criterion,
      ),
    });
    const result = await service.assess(task.id);
    expect(result.passed).toBe(false);
    expect(result.findings).toContainEqual(
      expect.objectContaining({
        code,
        evidenceIds: [source.id],
      }),
    );
    if (publishedAt === null) {
      expect(
        result.dimensions.find((d) => d.key === "temporal_validity")!.score,
      ).toBe(2);
    }
  });

  it("checks an undated source after it is used only by the report", async () => {
    const { repo, service, task } = await prepareResearch();
    const source = makeEvidence(task.id, { publishedAt: null });
    await repo.saveEntity("evidence", source);
    await service.saveReport(
      task.id,
      `已有样本不足以代表全市场，附加资料尚无明确公开日期，需要保留这项时间局限。[evidence:${source.id}]`,
    );
    const result = await service.assess(task.id);
    expect(result.passed).toBe(false);
    expect(result.findings).toContainEqual(
      expect.objectContaining({
        code: "UNKNOWN_PUBLICATION_DATE",
        severity: "warning",
        evidenceIds: [source.id],
      }),
    );
  });
});

describe("review source visibility", () => {
  it("lists all archived sources but only inlines adopted evidence", async () => {
    const { repo, task, evidence: adopted } = await prepareResearch();
    const unused = Array.from({ length: 31 }, (_, index) =>
      makeEvidence(task.id, {
        title: `未采用来源 ${index}`,
        publishedAt: index % 2 ? null : "2026-11-27T01:00:00.000Z",
        content: "UNUSED_BODY_NOT_READ ".repeat(650),
      }),
    );
    for (const source of unused) await repo.saveEntity("evidence", source);
    const bundle = await repo.getBundle(task.id);
    const { request, evidence } = reviewEvidence(bundle);
    expect(evidence).toHaveLength(32);
    expect(evidence.map((e) => e.id).sort()).toEqual(
      bundle.evidence.map((e) => e.id).sort(),
    );
    expect(request.prompt.length).toBeLessThan(100000);
    expect(request.prompt).not.toContain("UNUSED_BODY_NOT_READ");
    expect(evidence.find((e) => e.id === adopted.id)).toMatchObject({
      usedInResearch: true,
      usedInOutcome: false,
      sourceWindows: [expect.stringContaining(normalizeQuote(QUOTE))],
    });
    for (const source of unused) {
      const archived = evidence.find((e) => e.id === source.id)!;
      expect(archived.sourceWindows).toBeUndefined();
      expect(archived.exclusionReasons!.length).toBeGreaterThan(1);
      expect(archived.usedInResearch).toBe(false);
      expect(archived.scope).toContain("未内联原文");
    }
  });

  it("keeps report-only, criterion-only and hypothesis-only sources visible to the judge", async () => {
    const { repo, service, task, consensus } = await prepareResearch();
    const sources = [
      "REPORT_SOURCE",
      "CRITERION_SOURCE",
      "HYPOTHESIS_SUPPORT",
      "HYPOTHESIS_COUNTER",
    ].map((marker) =>
      makeEvidence(task.id, {
        content:
          marker + " 原始资料的测试内容，需要在独立复核中核查其支持关系。",
      }),
    );
    for (const source of sources) await repo.saveEntity("evidence", source);
    const frozen = (await repo.getBundle(task.id)).criteria[0]!;
    await repo.saveEntity("criteria", {
      ...frozen,
      criteria: frozen.criteria.map((criterion, index) =>
        index === 0
          ? { ...criterion, evidenceIds: [sources[1]!.id] }
          : criterion,
      ),
    });
    await service.saveReport(
      task.id,
      `公开样本存在明显局限，报告采用这份材料补充讨论，并未据此宣称全市场一致。[evidence:${sources[0]!.id}]`,
    );
    await service.addHypothesis(task.id, {
      consensusId: consensus.id,
      title: "用于软件测试的假设",
      statement: "需求增长可能低于公开样本中的预期水平。",
      divergence: "当前样本预期增长，这里检查增长低于预期的情况。",
      mechanism: "库存调整可能改变实际销售与需求之间的关系。",
      evidenceIds: [sources[2]!.id],
      counterEvidenceIds: [sources[3]!.id],
      counterEvidenceSearch: "已查阅用于软件测试的支持和反对资料并保留原文。",
      falsifier: "如果正式披露的需求增速没有降低，则本假设失败。",
      resolutionDate: "2027-06-30",
      prediction: "核查该验证期间的实际需求增速是否下降。",
    });
    const { evidence } = reviewEvidence(await repo.getBundle(task.id));
    for (const source of sources) {
      expect(evidence.find((e) => e.id === source.id)).toMatchObject({
        usedInResearch: true,
        sourceWindows: [normalizeQuote(source.content)],
      });
    }
  });
});

