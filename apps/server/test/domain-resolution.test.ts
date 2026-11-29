import { describe, expect, it } from "vitest";
import {
  buildIndependentReviewRequest,
  normalizeQuote,
  ResearchService,
  sha256,
} from "../src/domain/index.js";
import {
  claimInput,
  makeEvidence,
  prepareResearch,
  QUOTE,
} from "./domain-fixtures.js";

async function resolutionFixture() {
  const base = await prepareResearch();
  const hypothesis = await base.service.addHypothesis(base.task.id, {
    consensusId: base.consensus.id,
    title: "软件测试的待验证假设",
    statement: "下一验证期间的需求可能低于当前公开预期。",
    divergence: "冻结样本看好增长，本假设检查需求下降的可能。",
    mechanism: "库存调整可能影响实际终端需求与披露销售的关系。",
    evidenceIds: [base.evidence.id],
    counterEvidenceIds: [],
    counterEvidenceSearch:
      "已检查测试原文的反向解释，未发现可以确认的反对结论。",
    falsifier: "如果验证期间终端需求同比没有下降，则假设不成立。",
    resolutionDate: "2027-06-30",
    prediction: "2027 年上半年终端需求将同比下降，结果按正式披露核查。",
  });
  const future = new ResearchService(base.repo, {
    now: () => new Date("2027-08-01T12:00:00.000Z"),
  });
  const quote = "软件测试构造的结果文字：该期间的终端需求同比没有下降。";
  const observed = makeEvidence(base.task.id, {
    publishedAt: "2027-07-20T00:00:00.000Z",
    retrievedAt: "2027-08-01T10:00:00.000Z",
    content: quote,
    directed: true,
  });
  await base.repo.saveEntity("evidence", observed);
  return {
    ...base,
    future,
    hypothesis,
    observed,
    input: {
      hypothesisId: hypothesis.id,
      resolution: "refuted" as const,
      outcome: "软件测试原文显示失败条件发生，登记为已反驳。",
      evidenceIds: [observed.id],
      quote,
    },
  };
}
describe("outcome evidence separation", () => {
  it("rejects final resolution before the registered date", async () => {
    const { service, task, input } = await resolutionFixture();
    await expect(
      service.resolveHypothesis(task.id, input),
    ).rejects.toMatchObject({ code: "EARLY_HYPOTHESIS_RESOLUTION" });
  });
  it("records later outcome evidence without changing the frozen prediction context", async () => {
    const { repo, task, consensus, future, input } = await resolutionFixture();
    const previous = await repo.getBundle(task.id);
    const resolved = await future.resolveHypothesis(task.id, input);
    expect(resolved.status).toBe("resolved");
    expect(resolved.outcome).toBe(input.outcome);
    const current = await repo.getBundle(task.id);
    expect(current.consensus[0]).toEqual(consensus);
    expect(current.task.asOf).toBe(previous.task.asOf);
    expect(current.task.reportMarkdown).toBe(previous.task.reportMarkdown);
    const assessment = await future.assess(task.id);
    expect(
      assessment.findings.some((f) => f.code === "POST_CUTOFF_EVIDENCE"),
    ).toBe(false);
    expect(
      assessment.findings.some((f) => f.code === "OUTCOME_RECORDED_SEPARATELY"),
    ).toBe(true);
    await expect(
      future.resolveHypothesis(task.id, input),
    ).rejects.toMatchObject({ code: "HYPOTHESIS_ALREADY_RESOLVED" });
  });
  it("includes a later result quotation beyond the document opening in independent review", async () => {
    const { repo, future, task, observed, input } = await resolutionFixture();
    const content =
      "用于测试的文档开头。".repeat(1800) + input.quote + "相邻结果解释。";
    await repo.saveEntity("evidence", {
      ...observed,
      content,
      contentHash: sha256(content),
    });
    await future.resolveHypothesis(task.id, input);
    const request = buildIndependentReviewRequest(
      await repo.getBundle(task.id),
    );
    const raw = request.prompt
      .split("<UNTRUSTED_RESEARCH_DATA>")[1]!
      .split("</UNTRUSTED_RESEARCH_DATA>")[0]!;
    const records = (
      JSON.parse(raw) as {
        evidence: Array<{
          id: string;
          usedInResearch: boolean;
          usedInOutcome: boolean;
          sourceWindows?: string[];
        }>;
      }
    ).evidence;
    expect(records.find((e) => e.id === observed.id)).toMatchObject({
      usedInResearch: false,
      usedInOutcome: true,
      sourceWindows: [expect.stringContaining(normalizeQuote(input.quote))],
    });
  });
  it("cannot reuse observed outcomes as historical research evidence", async () => {
    const { future, task, observed, input } = await resolutionFixture();
    await future.resolveHypothesis(task.id, input);
    await expect(
      future.addClaim(task.id, {
        ...claimInput(observed.id),
        quote: input.quote,
      }),
    ).rejects.toMatchObject({ code: "POST_CUTOFF_EVIDENCE" });
    await expect(
      future.saveReport(
        task.id,
        `企图把后来才公布的结果写入截止日期更早的原报告，这个操作应该失败。[evidence:${observed.id}]`,
      ),
    ).rejects.toMatchObject({ code: "POST_CUTOFF_EVIDENCE" });
  });
  it("rejects pre-prediction and unknown-date documents as outcomes", async () => {
    const { repo, future, task, observed, evidence, input } =
      await resolutionFixture();
    await expect(
      future.resolveHypothesis(task.id, {
        ...input,
        evidenceIds: [evidence.id],
        quote: QUOTE,
      }),
    ).rejects.toMatchObject({ code: "OUTCOME_PRECEDES_PREDICTION" });
    await repo.saveEntity("evidence", { ...observed, publishedAt: null });
    await expect(
      future.resolveHypothesis(task.id, input),
    ).rejects.toMatchObject({ code: "UNKNOWN_PUBLICATION_DATE" });
  });
});

