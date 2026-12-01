import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  EVALUATOR_VERSION,
  evaluationTaskset,
  tasksetHash,
} from "../src/domain/index.js";
import {
  evaluateResearchPairs,
  type ResearchComparison,
} from "../src/evolution/evaluation.js";
import {
  fixtureReview,
  MemoryRepository,
  makeTask,
  prepareResearch,
  reviewer,
} from "./domain-fixtures.js";

// These fixtures verify software gates only; they are not measured model or research results.
async function fixture() {
  const repo = new MemoryRepository();
  const ownerId = randomUUID();
  const comparison: ResearchComparison = {
    ownerId,
    split: "dev",
    pairs: [],
    baselineStrategyId: "baseline",
    candidateStrategyId: "candidate",
    model: "fixture-generator",
    reviewerModel: "fixture-reviewer",
    providerId: "fixture-provider",
    startedAt: "2026-11-27T10:00:00.000Z",
    tasksetVersion: evaluationTaskset.version,
    tasksetHash: tasksetHash(),
    evaluatorVersion: EVALUATOR_VERSION,
  };
  for (const definition of evaluationTaskset.tasks.filter(
    (task) => task.split === "dev",
  )) {
    const ids: string[] = [];
    for (const strategy of ["baseline", "candidate"]) {
      const task = makeTask(repo, {
        ownerId,
        question: definition.question,
        asOf: definition.asOf,
        strategyVersion: strategy,
        agentRevisionId: strategy,
        modelBinding: {
          providerId: comparison.providerId,
          modelId: comparison.model,
          source: "custom",
          displayName: "Software fixture",
          selectedBy: { mode: "auto" },
          boundAt: "2026-11-27T11:00:00.000Z",
        },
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
          strategy === "baseline" ? 3 : 4,
        ),
        reviewer(),
      );
      await repo.updateTask(task.id, { status: "completed" });
      ids.push(task.id);
    }
    comparison.pairs.push({
      definitionId: definition.id,
      baselineTaskId: ids[0]!,
      candidateTaskId: ids[1]!,
    });
  }
  return {
    repo,
    comparison,
    evaluate: () =>
      evaluateResearchPairs(
        repo,
        comparison,
        evaluationTaskset,
        new Date("2026-11-27T14:00:00.000Z"),
      ),
  };
}
describe("evolution comparison integrity", () => {
  it("reads isolated review records and reproduces programmatic checks", async () => {
    const { evaluate } = await fixture();
    const result = await evaluate();
    expect(result.reasons).toEqual([]);
    expect(result.eligible).toBe(true);
    expect(result.validatedPairs).toBe(12);
    expect(result.meanGain).toBe(1);
  });
  it("rejects missing, failed and foreign-account tasks rather than selecting successes", async () => {
    const { repo, comparison, evaluate } = await fixture();
    const pair = comparison.pairs[0]!;
    await repo.updateTask(pair.candidateTaskId, {
      status: "failed",
      ownerId: randomUUID(),
    });
    const result = await evaluate();
    expect(result.eligible).toBe(false);
    expect(result.validatedPairs).toBe(11);
    expect(result.reasons.some((reason) => reason.includes("账户"))).toBe(true);
  });
  it("rejects the wrong model binding even when the displayed model name matches", async () => {
    const { repo, comparison, evaluate } = await fixture();
    const id = comparison.pairs[0]!.candidateTaskId;
    const task = (await repo.getTask(id))!;
    await repo.updateTask(id, {
      modelBinding: { ...task.modelBinding!, providerId: "different-provider" },
    });
    expect((await evaluate()).eligible).toBe(false);
  });
  it("does not accept self-review or altered research material", async () => {
    const { repo, comparison, evaluate } = await fixture();
    const id = comparison.pairs[0]!.candidateTaskId;
    const bundle = await repo.getBundle(id);
    const independent = bundle.assessments.find(
      (assessment) => assessment.kind === "independent",
    )!;
    await repo.saveEntity("assessments", {
      ...independent,
      provenance: {
        ...independent.provenance!,
        reviewerThreadId: bundle.task.threadId!,
      },
    });
    expect((await evaluate()).eligible).toBe(false);
  });
  it("requires the complete frozen partition", async () => {
    const { comparison, evaluate } = await fixture();
    comparison.pairs.pop();
    expect((await evaluate()).eligible).toBe(false);
  });
});
