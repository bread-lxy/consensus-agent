import { describe, expect, it } from "vitest";
import {
  EVALUATOR_VERSION,
  evaluateStrategyCandidate,
  evaluationTaskset,
  type StrategyEvaluationRun,
  sha256,
  tasksetHash,
  validateTasksetIsolation,
} from "../src/domain/index.js";
import {
  fixtureReview,
  MemoryRepository,
  makeTask,
  prepareResearch,
  reviewer,
} from "./domain-fixtures.js";

// All grades below are explicit software fixtures. They must never be published as benchmark/model results.
async function evaluationFixture(candidateScore = 4) {
  const repo = new MemoryRepository();
  repo.strategies.set("baseline", {
    id: "baseline",
    name: "基准测试策略",
    instructions: "固定测试基准指令",
    status: "active",
    createdAt: "2026-11-26T00:00:00.000Z",
    parentId: null,
    rationale: "软件测试",
    evaluation: null,
  });
  repo.strategies.set("candidate", {
    id: "candidate",
    name: "候选测试策略",
    instructions: "固定测试候选指令",
    status: "candidate",
    createdAt: "2026-11-26T00:00:00.000Z",
    parentId: "baseline",
    rationale: "软件测试",
    evaluation: null,
  });
  const pairs: StrategyEvaluationRun["pairs"] = [];
  for (const definition of evaluationTaskset.tasks) {
    const ids: string[] = [];
    for (const strategy of ["baseline", "candidate"]) {
      const task = makeTask(repo, {
        question: definition.question,
        asOf: definition.asOf,
        strategyVersion: strategy,
      });
      const { service } = await prepareResearch({
        repo,
        task,
        criteria: definition.criteria,
      });
      await service.assess(task.id);
      const request = await service.prepareIndependentReview(task.id);
      await service.saveIndependentReview(
        task.id,
        request,
        fixtureReview(
          await repo.getBundle(task.id),
          strategy === "baseline" ? 3 : candidateScore,
        ),
        reviewer(),
      );
      await repo.updateTask(task.id, { status: "completed" });
      ids.push(task.id);
    }
    pairs.push({
      definitionId: definition.id,
      split: definition.split,
      baselineTaskId: ids[0]!,
      candidateTaskId: ids[1]!,
    });
  }
  const run: StrategyEvaluationRun = {
    id: "fixture-run",
    candidateStrategyId: "candidate",
    baselineStrategyId: "baseline",
    tasksetVersion: evaluationTaskset.version,
    evaluatorVersion: EVALUATOR_VERSION,
    generationModel: "fixture-generator",
    reviewerModel: "fixture-reviewer",
    startedAt: "2026-11-27T10:00:00.000Z",
    completedAt: "2026-11-27T13:00:00.000Z",
    budget: { maxToolCalls: 50, maxTokens: 100000, maxRevisions: 3 },
    pairs,
    candidateInstructionsHash: sha256(
      repo.strategies.get("candidate")!.instructions,
    ),
    baselineInstructionsHash: sha256(
      repo.strategies.get("baseline")!.instructions,
    ),
    tasksetHash: tasksetHash(),
    optimizerSawHoldout: false,
  };
  repo.runs.set(run.id, run);
  return {
    repo,
    run,
    evaluate: () =>
      evaluateStrategyCandidate(
        repo,
        "candidate",
        run.id,
        evaluationTaskset,
        new Date("2026-11-27T14:00:00.000Z"),
      ),
  };
}
describe("real-task definitions and strategy gate", () => {
  it("defines 12 developer and 12 entity-disjoint held-out tasks without invented results", () => {
    expect(
      evaluationTaskset.tasks.filter((t) => t.split === "dev"),
    ).toHaveLength(12);
    expect(
      evaluationTaskset.tasks.filter((t) => t.split === "heldout"),
    ).toHaveLength(12);
    expect(validateTasksetIsolation(evaluationTaskset)).toEqual([]);
    expect(evaluationTaskset.status).toBe("definitions_only");
    expect(
      evaluationTaskset.tasks.every((t) => !("score" in t) && !("result" in t)),
    ).toBe(true);
  });
  it("blocks activation when an asserted evaluation has no actual task records", async () => {
    const { repo, evaluate } = await evaluationFixture();
    repo.tasks.clear();
    const decision = await evaluate();
    expect(decision.eligible).toBe(false);
    expect(decision.summary.validatedPairs).toBe(0);
    expect(repo.strategies.get("candidate")!.status).toBe("candidate");
  });
  it("can approve a complete synthetic software fixture without mutating strategy status", async () => {
    const { repo, evaluate } = await evaluationFixture();
    const decision = await evaluate();
    expect(decision.reasons).toEqual([]);
    expect(decision.eligible).toBe(true);
    expect(decision.summary.dev.meanGain).toBe(1);
    expect(decision.summary.heldout.pairs).toBe(12);
    expect(repo.strategies.get("candidate")!.status).toBe("candidate");
  });
  it("does not activate a candidate on self-reported or unchanged high scores", async () => {
    const { evaluate } = await evaluationFixture(3);
    const decision = await evaluate();
    expect(decision.eligible).toBe(false);
    expect(decision.reasons.some((r) => r.includes("平均改善"))).toBe(true);
  });
  it("rejects a v1 evaluation run under the v2 evaluator", async () => {
    const { run, evaluate } = await evaluationFixture();
    run.evaluatorVersion = "research-evaluation-v1";
    const decision = await evaluate();
    expect(decision.eligible).toBe(false);
    expect(decision.reasons.some((reason) => reason.includes("评估版本"))).toBe(
      true,
    );
  });
  it("does not treat saved v1 scores as current v2 assessments", async () => {
    const { repo, run, evaluate } = await evaluationFixture();
    const taskId = run.pairs[0]?.candidateTaskId;
    if (!taskId) throw new Error("Missing paired software-test task");
    const bundle = await repo.getBundle(taskId);
    for (const assessment of bundle.assessments)
      await repo.saveEntity("assessments", {
        ...assessment,
        rubricVersion: "research-integrity-v1",
      });
    const decision = await evaluate();
    expect(decision.eligible).toBe(false);
    expect(
      decision.reasons.some((reason) => reason.includes("缺少当前研究版本")),
    ).toBe(true);
    expect(
      (await repo.getBundle(taskId)).assessments.every(
        (assessment) => assessment.rubricVersion === "research-integrity-v1",
      ),
    ).toBe(true);
  });
  it("rejects selective successful-task submission", async () => {
    const { run, evaluate } = await evaluationFixture();
    run.pairs.pop();
    const decision = await evaluate();
    expect(decision.eligible).toBe(false);
    expect(decision.reasons.some((r) => r.includes("全部唯一配对"))).toBe(true);
  });
  it("rejects strategy editing after measurement", async () => {
    const { repo, evaluate } = await evaluationFixture();
    repo.strategies.get("candidate")!.instructions += "事后修改";
    const decision = await evaluate();
    expect(decision.eligible).toBe(false);
    expect(decision.reasons.some((r) => r.includes("评测后发生改变"))).toBe(
      true,
    );
  });
  it("rejects an altered task question even when saved scores look excellent", async () => {
    const { repo, run, evaluate } = await evaluationFixture();
    await repo.updateTask(run.pairs[0]!.candidateTaskId, {
      question: "换成一个更容易的问题以便得到高分。",
    });
    const decision = await evaluate();
    expect(decision.eligible).toBe(false);
    expect(decision.reasons.some((r) => r.includes("原题"))).toBe(true);
  });
  it("rejects self-review provenance and does not replace it with program scores", async () => {
    const { repo, run, evaluate } = await evaluationFixture(),
      taskId = run.pairs[0]!.candidateTaskId;
    const bundle = await repo.getBundle(taskId),
      independent = bundle.assessments.find((a) => a.kind === "independent")!;
    await repo.saveEntity("assessments", {
      ...independent,
      provenance: {
        ...independent.provenance!,
        reviewerThreadId: bundle.task.threadId!,
      },
    });
    const decision = await evaluate();
    expect(decision.eligible).toBe(false);
    expect(decision.reasons.some((r) => r.includes("独立复核来源"))).toBe(true);
  });
  it("rejects exposure to held-out results and reuse of a completed held-out panel", async () => {
    const { repo, run, evaluate } = await evaluationFixture();
    run.optimizerSawHoldout = true;
    expect(
      (await evaluate()).reasons.some((r) => r.includes("看过留出结果")),
    ).toBe(true);
    run.optimizerSawHoldout = false;
    repo.runs.set("earlier-run", {
      ...run,
      id: "earlier-run",
      startedAt: "2026-11-26T00:00:00.000Z",
      completedAt: "2026-11-26T20:00:00.000Z",
    });
    const decision = await evaluate();
    expect(decision.eligible).toBe(false);
    expect(decision.reasons.some((r) => r.includes("先前的确认性运行"))).toBe(
      true,
    );
  });
});

