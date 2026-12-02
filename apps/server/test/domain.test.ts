import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  buildIndependentReviewRequest,
  dimensionKeys,
  inspectReportCitations,
  parseIndependentReviewOutput,
  ResearchService,
  sha256,
} from "../src/domain/index.js";
import {
  claimInput,
  consensusInput,
  defaultCriteria,
  fixtureReview,
  MemoryRepository,
  makeEvidence,
  makeTask,
  NOW,
  prepareResearch,
  QUOTE,
  reviewer,
} from "./domain-fixtures.js";

async function setup(freeze = true) {
  const repo = new MemoryRepository(),
    task = makeTask(repo),
    service = new ResearchService(repo, { now: () => NOW });
  if (freeze)
    await service.freezeCriteria(task.id, { criteria: defaultCriteria });
  const evidence = makeEvidence(task.id);
  await repo.saveEntity("evidence", evidence);
  return { repo, task, service, evidence };
}
describe("grounded claims", () => {
  it("rejects invented quotations and foreign evidence", async () => {
    const { service, task, repo, evidence } = await setup();
    await expect(
      service.addClaim(task.id, {
        ...claimInput(evidence.id),
        quote: "原文从未说过的显著盈利增长。",
      }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_QUOTE" });
    await expect(
      service.addClaim(task.id, claimInput(randomUUID())),
    ).rejects.toMatchObject({ code: "EVIDENCE_NOT_FOUND" });
    const other = makeEvidence(randomUUID());
    await repo.saveEntity("evidence", other);
    await expect(
      service.addClaim(task.id, claimInput(other.id)),
    ).rejects.toMatchObject({ code: "EVIDENCE_NOT_FOUND" });
    expect((await repo.getBundle(task.id)).claims).toHaveLength(0);
  });
  it("accepts only whitespace/Unicode normalization, preserving quote meaning", async () => {
    const { service, task, repo, evidence } = await setup();
    const quote = "Revenue growth remains uncertain.";
    await repo.saveEntity("evidence", {
      ...evidence,
      content: "Revenue\n growth remains uncertain.",
      contentHash: sha256("Revenue\n growth remains uncertain."),
    });
    const result = await service.addClaim(task.id, {
      ...claimInput(evidence.id),
      quote,
    });
    expect(result.quote).toBe(quote);
  });
  it("requires the quotation to occur in every attached source", async () => {
    const { service, task, repo, evidence } = await setup();
    const unrelated = makeEvidence(task.id, {
      content: "这个来源讨论不同的事项，没有对应引文。",
    });
    await repo.saveEntity("evidence", unrelated);
    await expect(
      service.addClaim(task.id, {
        ...claimInput(evidence.id),
        evidenceIds: [evidence.id, unrelated.id],
      }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_QUOTE" });
  });
  it.each([
    ["POST_CUTOFF_EVIDENCE", { publishedAt: "2026-11-27T01:00:00.000Z" }],
    ["FUTURE_RETRIEVAL", { retrievedAt: "2026-11-28T00:00:00.000Z" }],
    ["CONTENT_HASH_MISMATCH", { contentHash: "0".repeat(64) }],
    ["INVALID_SOURCE_URL", { url: "file:///private.txt" }],
    ["MISSING_SOURCE_IDENTITY", { sourceGroup: "" }],
  ])("rejects invalid source state: %s", async (code, patch) => {
    const { service, task, repo, evidence } = await setup();
    await repo.saveEntity("evidence", { ...evidence, ...patch });
    await expect(
      service.addClaim(task.id, claimInput(evidence.id)),
    ).rejects.toMatchObject({ code });
  });
  it("rejects future research dates and incomplete numerical context", async () => {
    const { service, task, repo, evidence } = await setup();
    await expect(
      service.addClaim(task.id, { ...claimInput(evidence.id), value: 10 }),
    ).rejects.toMatchObject({ code: "INCOMPLETE_METRIC_CONTEXT" });
    await repo.updateTask(task.id, { asOf: "2027-01-01T00:00:00.000Z" });
    await expect(
      service.addClaim(task.id, claimInput(evidence.id)),
    ).rejects.toMatchObject({ code: "FUTURE_AS_OF" });
  });
  it("makes repeated identical claim submissions idempotent", async () => {
    const { service, task, repo, evidence } = await setup();
    const [a, b] = await Promise.all([
      service.addClaim(task.id, claimInput(evidence.id)),
      service.addClaim(task.id, claimInput(evidence.id)),
    ]);
    expect(a.id).toBe(b.id);
    expect((await repo.getBundle(task.id)).claims).toHaveLength(1);
  });
});
describe("financial units", () => {
  it("accepts standard single-character units when the numerical context is complete", async () => {
    const { service, task, repo, evidence } = await setup();
    const quote = "2026 年上半年经营利润率为 10%，使用相同会计口径。";
    await repo.saveEntity("evidence", {
      ...evidence,
      content: quote,
      contentHash: sha256(quote),
    });
    const claim = await service.addClaim(task.id, {
      ...claimInput(evidence.id),
      quote,
      statement: "该机构报告上半年经营利润率为百分之十。",
      value: 10,
      unit: "%",
      period: "2026H1",
      metric: "经营利润率",
    });
    expect(claim.unit).toBe("%");
  });
});
describe("frozen criteria and consensus", () => {
  it("prevents replacing criteria after seeing results", async () => {
    const { service, task } = await setup(false);
    await service.freezeCriteria(task.id, { criteria: defaultCriteria });
    await expect(
      service.freezeCriteria(task.id, { criteria: defaultCriteria }),
    ).rejects.toMatchObject({ code: "CRITERIA_ALREADY_FROZEN" });
  });
  it("does not allow all task-specific criteria to become optional", async () => {
    const { service, task } = await setup();
    await expect(
      service.freezeCriteria(task.id, {
        criteria: defaultCriteria.map((c) => ({ ...c, required: false })),
      }),
    ).rejects.toMatchObject({ code: "NO_REQUIRED_CRITERIA" });
  });
  it("rejects criteria frozen after claims", async () => {
    const { service, task, evidence, repo } = await setup();
    await service.addClaim(task.id, claimInput(evidence.id));
    // Reconstruct a legacy record persisted by releases without admission guards.
    repo.entities.get("criteria")?.clear();
    await expect(
      service.freezeCriteria(task.id, { criteria: defaultCriteria }),
    ).rejects.toMatchObject({ code: "LATE_CRITERIA_FREEZE" });
  });
  it("blocks directed evidence even when excluded from the selected sample", async () => {
    const { service, task, repo, evidence } = await setup();
    const claim = await service.addClaim(task.id, claimInput(evidence.id));
    await repo.saveEntity(
      "evidence",
      makeEvidence(task.id, { directed: true }),
    );
    await expect(
      service.freezeConsensus(task.id, consensusInput([claim.id])),
    ).rejects.toMatchObject({ code: "SAMPLING_ALREADY_DIRECTED" });
  });
  it("cannot remove a recorded opposing actor from the frozen distribution", async () => {
    const { service, task, evidence } = await setup();
    const first = await service.addClaim(task.id, claimInput(evidence.id));
    await service.addClaim(task.id, {
      ...claimInput(evidence.id, "测试机构乙"),
      stance: "opposes",
    });
    await expect(
      service.freezeConsensus(task.id, consensusInput([first.id])),
    ).rejects.toMatchObject({ code: "INCOMPLETE_CONSENSUS_SAMPLE" });
  });
  it("counts repeated actors once and treats conflicting views as uncertain", async () => {
    const { service, task, evidence } = await setup();
    const a = await service.addClaim(
      task.id,
      claimInput(evidence.id, "Research House"),
    );
    const b = await service.addClaim(task.id, {
      ...claimInput(evidence.id, "  research   house  "),
      statement: "另一篇报道重复了这个机构的增长预期。",
    });
    const c = await service.addClaim(task.id, {
      ...claimInput(evidence.id, "Research House"),
      stance: "opposes",
    });
    const frozen = await service.freezeConsensus(
      task.id,
      consensusInput([a.id, b.id, c.id]),
    );
    expect(frozen.positions).toHaveLength(1);
    expect(frozen.positions[0]!.stance).toBe("uncertain");
    expect(frozen.positions[0]!.actors).toHaveLength(1);
    await expect(
      service.freezeConsensus(task.id, consensusInput([a.id, b.id, c.id])),
    ).rejects.toMatchObject({ code: "CONSENSUS_ALREADY_FROZEN" });
  });
  it("requires original-source names for declared actor aliases", async () => {
    const { service, task, repo, evidence } = await setup();
    const content = `${QUOTE} Research House 全称为 Research Holdings。`;
    await repo.saveEntity("evidence", {
      ...evidence,
      content,
      contentHash: sha256(content),
    });
    const a = await service.addClaim(
      task.id,
      claimInput(evidence.id, "Research House"),
    );
    const b = await service.addClaim(
      task.id,
      claimInput(evidence.id, "Research Holdings"),
    );
    const frozen = await service.freezeConsensus(task.id, {
      ...consensusInput([a.id, b.id]),
      actorAliases: [
        {
          canonicalActor: "Research Holdings",
          aliases: ["Research House"],
          evidenceIds: [evidence.id],
        },
      ],
    });
    expect(frozen.positions[0]!.actors).toEqual(["Research Holdings"]);
  });
  it("does not treat undated pages as proven historical sample members", async () => {
    const { service, task, repo, evidence } = await setup();
    await repo.saveEntity("evidence", { ...evidence, publishedAt: null });
    const claim = await service.addClaim(task.id, claimInput(evidence.id));
    await expect(
      service.freezeConsensus(task.id, consensusInput([claim.id])),
    ).rejects.toMatchObject({ code: "UNKNOWN_PUBLICATION_DATE" });
  });
});
describe("testable hypotheses and report citations", () => {
  it("allows an honest absence of counterevidence and forbids invented resolution", async () => {
    const { service, task, evidence, consensus } = await prepareResearch();
    const input = {
      consensusId: consensus.id,
      title: "测试性的需求变化假设",
      statement: "实际需求可能低于当前公开样本描述的水平。",
      divergence: "公开样本预期增长，此处检验需求下降的可能。",
      mechanism: "库存增加可能掩盖了终端需求的实际变化。",
      evidenceIds: [evidence.id],
      counterEvidenceIds: [],
      counterEvidenceSearch:
        "已检查原始披露和反向解释，当前资料不足以确定直接反证。",
      falsifier: "如果验证期间终端需求没有下降，则该假设失败。",
      resolutionDate: "2027-06-30",
      prediction: "验证 2027 年上半年披露的终端需求是否同比下降。",
    };
    await expect(
      service.addHypothesis(task.id, { ...input, consensusId: randomUUID() }),
    ).rejects.toMatchObject({ code: "HYPOTHESIS_WITHOUT_CONSENSUS" });
    await expect(
      service.addHypothesis(task.id, {
        ...input,
        resolutionDate: "2026-11-20",
      }),
    ).rejects.toMatchObject({ code: "NON_PROSPECTIVE_RESOLUTION" });
    await expect(
      service.addHypothesis(task.id, {
        ...input,
        status: "resolved",
        outcome: "获利",
      }),
    ).rejects.toThrow();
    const hypothesis = await service.addHypothesis(task.id, input);
    expect(hypothesis.status).toBe("candidate");
    expect(hypothesis.outcome).toBeNull();
    const sameDocument = await service.addHypothesis(task.id, {
      ...input,
      counterEvidenceIds: [evidence.id],
    });
    expect(sameDocument.counterEvidenceIds).toEqual([evidence.id]);
  });
  it("rejects invented, malformed and unfinished citation tags", async () => {
    const { service, task } = await prepareResearch();
    for (const citation of [
      `[evidence:${randomUUID()}]`,
      "[evidence:not-a-uuid]",
      "[evidence:",
    ]) {
      await expect(
        service.saveReport(
          task.id,
          `这是一段足够长的测试报告，包含一个无法验证的来源引用，需要阻止它被保存。${citation}`,
        ),
      ).rejects.toMatchObject({ code: "INVALID_REPORT_CITATIONS" });
    }
  });
  it("does not award citation coverage to inline, fenced or indented code examples", async () => {
    const { service, task, evidence } = await prepareResearch();
    const markdown = `报告只给出引用格式示例，尚未提供正文中的证据链接。\n\n\`[evidence:${evidence.id}]\`\n\n\`\`\`text\n[evidence:${evidence.id}]\n\`\`\`\n\n    [evidence:${evidence.id}]`;
    expect(inspectReportCitations(markdown, [evidence]).evidenceIds).toEqual(
      [],
    );
    await service.saveReport(task.id, markdown);
    const assessment = await service.assess(task.id);
    expect(assessment.passed).toBe(false);
    expect(assessment.findings.some((f) => f.code === "UNCITED_REPORT")).toBe(
      true,
    );
  });
  it("validates actual prose and table citations while ignoring invented IDs in code", async () => {
    const { evidence } = await prepareResearch();
    const markdown = `代码示例 \`[evidence:${randomUUID()}]\`\n\n| 论断 | 证据 |\n| --- | --- |\n| 样本观点 | [evidence:${evidence.id}] |`;
    expect(inspectReportCitations(markdown, [evidence])).toEqual({
      evidenceIds: [evidence.id],
      unknown: [],
      malformed: [],
    });
  });
  it("permits ordinary research without unsupported novelty", async () => {
    const { service, task } = await prepareResearch();
    const result = await service.assess(task.id);
    expect(result.kind).toBe("programmatic");
    expect(result.passed).toBe(true);
    expect(result.dimensions.map((d) => d.key)).toEqual([...dimensionKeys]);
    expect(
      result.findings.some((f) => f.code === "NO_HYPOTHESIS_DECLARED"),
    ).toBe(true);
  });
  it("reports concrete defects without fabricating an independent score", async () => {
    const { service, task, repo } = await setup(false);
    const result = await service.assess(task.id);
    expect(result.passed).toBe(false);
    expect(result.dimensions).toHaveLength(6);
    expect(result.findings.map((f) => f.code)).toContain(
      "TASK_CRITERIA_NOT_FROZEN",
    );
    expect(
      (await repo.getBundle(task.id)).assessments.every(
        (a) => a.kind === "programmatic",
      ),
    ).toBe(true);
  });
});
describe("isolated review", () => {
  it("rejects self-declared pass flags, duplicated dimensions and changed criteria", async () => {
    const { repo, task } = await prepareResearch();
    const bundle = await repo.getBundle(task.id),
      output = fixtureReview(bundle);
    expect(() =>
      parseIndependentReviewOutput({ ...output, passed: true }, bundle),
    ).toThrow();
    expect(() =>
      parseIndependentReviewOutput(
        { ...output, dimensions: Array(6).fill(output.dimensions[0]) },
        bundle,
      ),
    ).toThrowError(/六个不同维度/);
    expect(() =>
      parseIndependentReviewOutput({ ...output, criteria: [] }, bundle),
    ).toThrowError(/冻结标准/);
    expect(() =>
      parseIndependentReviewOutput("```json\n{}\n```", bundle),
    ).toThrowError(/完整 JSON/);
  });
  it("rejects unknown evidence in model review and overly large review context", async () => {
    const { repo, task } = await prepareResearch();
    const bundle = await repo.getBundle(task.id),
      output = fixtureReview(bundle);
    output.criteria[0]!.evidenceIds = [randomUUID()];
    expect(() => parseIndependentReviewOutput(output, bundle)).toThrowError(
      /不存在的证据/,
    );
    expect(() =>
      buildIndependentReviewRequest(bundle, { maxInputCharacters: 1 }),
    ).toThrowError(/上下文预算/);
  });
  it("includes original publication-date context in independent review", async () => {
    const { repo, task, evidence } = await prepareResearch();
    const dateQuote =
      "Published on November 20, 2026, this document records the source opinion.";
    const content = `${dateQuote} ${evidence.content}`;
    await repo.saveEntity("evidence", {
      ...evidence,
      content,
      contentHash: sha256(content),
      metadata: {
        publicationDateBasis: {
          method: "quoted-publication-date",
          quote: dateQuote,
          requiresSemanticReview: true,
        },
      },
    });
    const request = buildIndependentReviewRequest(
      await repo.getBundle(task.id),
    );
    expect(request.prompt).toContain(dateQuote);
    expect(request.prompt).toContain("requiresSemanticReview");
    expect(request.prompt).toContain("不能把财报期间");
  });
  it("keeps programmatic results out of the judge prompt", async () => {
    const { repo, task, service } = await prepareResearch();
    const program = await service.assess(task.id);
    const request = await service.prepareIndependentReview(task.id);
    expect(request.prompt).not.toContain(program.id);
    expect(request.prompt).toContain("UNTRUSTED_RESEARCH_DATA");
    expect(request.outputSchema).toHaveProperty("type", "object");
  });
  it("rejects same-context reviewing and stale output after report changes", async () => {
    const { repo, task, service } = await prepareResearch();
    const request = await service.prepareIndependentReview(task.id),
      output = fixtureReview(await repo.getBundle(task.id));
    await expect(
      service.saveIndependentReview(task.id, request, output, {
        ...reviewer(),
        threadId: task.threadId,
      }),
    ).rejects.toMatchObject({ code: "REVIEW_CONTEXT_NOT_ISOLATED" });
    await service.saveReport(
      task.id,
      `${(await repo.getBundle(task.id)).task.reportMarkdown}\n新增一段明确说明样本局限的文字。`,
    );
    await expect(
      service.saveIndependentReview(task.id, request, output, reviewer()),
    ).rejects.toMatchObject({ code: "STALE_INDEPENDENT_REVIEW" });
  });
  it("detects evidence changes even if an external writer forgot to increment revision", async () => {
    const { repo, task, service, evidence } = await prepareResearch();
    const request = await service.prepareIndependentReview(task.id),
      output = fixtureReview(await repo.getBundle(task.id));
    await repo.saveEntity("evidence", {
      ...evidence,
      title: "外部写入后标题发生变化",
    });
    await expect(
      service.saveIndependentReview(task.id, request, output, reviewer()),
    ).rejects.toMatchObject({ code: "STALE_INDEPENDENT_REVIEW" });
  });
  it("cannot overwrite programmatic scores or pass an unmet required criterion", async () => {
    const { repo, task, service } = await prepareResearch();
    const program = await service.assess(task.id),
      request = await service.prepareIndependentReview(task.id),
      output = fixtureReview(await repo.getBundle(task.id));
    output.criteria[0]!.result = "uncertain";
    const independent = await service.saveIndependentReview(
      task.id,
      request,
      output,
      reviewer(),
    );
    expect(independent.passed).toBe(false);
    expect(
      independent.findings.some((f) => f.code === "REQUIRED_CRITERION_UNMET"),
    ).toBe(true);
    const persisted = (await repo.getBundle(task.id)).assessments.find(
      (a) => a.id === program.id,
    );
    expect(persisted).toEqual(program);
    expect(independent.provenance.reviewerThreadId).not.toBe(task.threadId);
  });
});
