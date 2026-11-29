import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import type { StrategyVersion } from "@consensus/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Repository } from "../src/db/repository.js";
import {
  EVALUATOR_VERSION,
  evaluationTaskset,
  type StrategyEvaluationRun,
  sha256,
  tasksetHash,
} from "../src/domain/index.js";
import type { EngineOptions, ResearchEngine } from "../src/engine.js";
import {
  MemoryRepository,
  makeTask,
  prepareResearch,
} from "./domain-fixtures.js";

const mock = vi.hoisted(() => ({
  start: vi.fn(),
  stop: vi.fn(async () => undefined),
  run: vi.fn(),
  thread: vi.fn(async (_options: unknown) => ({
    threadId: "proposal-fixture-thread",
    model: "fixture-generator",
  })),
}));
vi.mock("../src/runtime/index.js", () => ({
  CodexRuntime: class {
    start = mock.start;
    stop = mock.stop;
    runTurn = mock.run;
    startThread = mock.thread;
  },
  AiSdkRuntime: class {
    start = mock.start;
    stop = mock.stop;
    runTurn = mock.run;
    startThread = mock.thread;
  },
}));

import { StrategyService } from "../src/strategies.js";

// Tests verify lifecycle and prompt isolation, never model quality or measured strategy improvement.
const options: EngineOptions = {
  databaseUrl: "postgres://unused",
  dataDir:
    process.platform === "win32"
      ? "D:/Projects/consensus-agent/evals/.cache/strategy-tests"
      : tmpdir(),
  executable: "not-executed",
  origin: "http://127.0.0.1:4311",
  secret: "test-only-secret",
  concurrency: 2,
  defaultProvider: {
    protocol: "openai_compatible",
    baseUrl: "https://provider.example.test/v1",
    apiKey: "test-only-provider-key",
    providerId: "fixture-provider",
    models: [
      {
        id: "fixture-generator",
        displayName: "Fixture generator",
        providerId: "fixture-provider",
        protocol: "openai_compatible",
        baseUrl: "https://provider.example.test/v1",
        hasApiKey: true,
      },
    ],
  },
};
beforeEach(() => {
  vi.clearAllMocks();
  mock.start.mockResolvedValue({
    ready: true,
    authenticated: true,
    model: "fixture-generator",
    version: "test",
    message: "software-test-only",
  });
  mock.run.mockResolvedValue({
    status: "completed",
    threadId: "proposal-fixture-thread",
    turnId: "proposal-fixture-turn",
    text: "",
    output: {
      name: "未测量的测试候选策略",
      instructions:
        "检查原始资料和时间口径，保存证据，保持冻结样本和独立评估标准。".repeat(
          8,
        ),
      rationale:
        "这是单元测试构造的候选策略说明，不代表已经观察到真实研究质量改善。",
    },
  });
});
function setup() {
  const repo = new MemoryRepository();
  const baseline: StrategyVersion = {
    id: "baseline",
    name: "当前测试策略",
    instructions: "用于软件测试的固定当前研究指令。",
    status: "active",
    createdAt: "2026-11-26T00:00:00.000Z",
    parentId: null,
    rationale: "软件测试",
    evaluation: { heldout: "HOLDOUT_BASELINE_SECRET" },
  };
  const candidate: StrategyVersion = {
    ...baseline,
    id: "candidate",
    name: "候选测试策略",
    instructions: "用于软件测试的固定候选研究指令。",
    status: "candidate",
    parentId: "baseline",
    evaluation: null,
  };
  repo.strategies.set(baseline.id, baseline);
  repo.strategies.set(candidate.id, candidate);
  const engine = {
    runtimeStatus: vi.fn(async () => ({
      ready: true,
      authenticated: true,
      model: "fixture-generator",
      version: "test",
      message: "fixture",
    })),
    enqueue: vi.fn(async (id: string) => {
      await repo.updateTask(id, { status: "queued" });
    }),
  };
  const service = new StrategyService(
    repo as unknown as Repository,
    engine as unknown as ResearchEngine,
    options,
  );
  return { repo, baseline, candidate, engine, service };
}
function priorRun(repo: MemoryRepository): StrategyEvaluationRun {
  return {
    id: randomUUID(),
    candidateStrategyId: "old-candidate",
    baselineStrategyId: "baseline",
    tasksetVersion: evaluationTaskset.version,
    evaluatorVersion: EVALUATOR_VERSION,
    generationModel: "fixture-generator",
    reviewerModel: "fixture-generator",
    startedAt: "2026-11-26T00:00:00.000Z",
    completedAt: "2026-11-26T12:00:00.000Z",
    budget: { maxToolCalls: 10, maxTokens: 10000, maxRevisions: 3 },
    pairs: [],
    candidateInstructionsHash: sha256("old fixture"),
    baselineInstructionsHash: sha256(
      repo.strategies.get("baseline")!.instructions,
    ),
    tasksetHash: tasksetHash(),
    optimizerSawHoldout: false,
  };
}
describe("candidate proposal isolation", () => {
  it("provides only current development observations and excludes held-out summaries", async () => {
    const { repo, service } = setup();
    for (const [index, marker] of [
      [0, "DEVELOPMENT_VISIBLE"],
      [12, "HOLDOUT_TASK_SECRET"],
    ] as const) {
      const definition = evaluationTaskset.tasks[index]!,
        task = makeTask(repo, {
          question: definition.question,
          asOf: definition.asOf,
        });
      const research = await prepareResearch({
        repo,
        task,
        criteria: definition.criteria,
      });
      const assessment = await research.service.assess(task.id);
      await repo.saveEntity("assessments", {
        ...assessment,
        findings: [
          {
            code: "FIXTURE",
            severity: "info" as const,
            message: marker,
            evidenceIds: [],
          },
        ],
      });
      await repo.saveEntity("assessments", {
        ...assessment,
        id: randomUUID(),
        revision: assessment.revision - 1,
        findings: [
          {
            code: "FIXTURE",
            severity: "info" as const,
            message: "OUTDATED_SECRET",
            evidenceIds: [],
          },
        ],
      });
      await repo.saveEntity("assessments", {
        ...assessment,
        id: randomUUID(),
        rubricVersion: "research-integrity-v1",
        findings: [
          {
            code: "FIXTURE",
            severity: "info" as const,
            message: "OBSOLETE_RUBRIC_SCORE",
            evidenceIds: [],
          },
        ],
      });
      await repo.updateTask(task.id, { status: "completed" });
    }
    const result = await service.propose(
        "根据已有开发任务缺口提出可检验的指令改进。",
      ),
      prompt = mock.run.mock.calls[0]![0].prompt as string;
    expect(prompt).toContain("DEVELOPMENT_VISIBLE");
    expect(prompt).not.toContain("HOLDOUT_TASK_SECRET");
    expect(prompt).not.toContain("HOLDOUT_BASELINE_SECRET");
    expect(prompt).not.toContain("OUTDATED_SECRET");
    expect(prompt).not.toContain("OBSOLETE_RUBRIC_SCORE");
    expect(prompt).not.toContain(evaluationTaskset.tasks[12]!.question);
    expect(result.strategy.status).toBe("candidate");
    expect(result.strategy.evaluation).toBeNull();
    expect(repo.strategies.get("baseline")!.status).toBe("active");
    expect(mock.thread.mock.calls[0]?.[0]).toMatchObject({ review: true });
  });
  it("keeps proposals untested when there are no development observations", async () => {
    const { service } = setup();
    const result = await service.propose("需要一个尚未验证的研究策略假设。"),
      prompt = JSON.parse(mock.run.mock.calls[0]![0].prompt as string);
    expect(prompt.developmentObservations).toEqual([]);
    expect(prompt.constraints).toContain("untested");
    expect(result.strategy.evaluation).toBeNull();
  });
});
describe("evaluation job preparation", () => {
  it("persists the complete run and fixed criteria before any research job can execute", async () => {
    const { repo, engine, service } = setup();
    engine.enqueue.mockImplementation(async (id: string) => {
      const mapping = await repo.getSetting<{ runId: string }>(
          `evaluation-task:${id}`,
        ),
        task = await repo.getTask(id);
      expect(mapping).not.toBeNull();
      expect(
        (await repo.getStrategyEvaluationRun(mapping!.runId))!.pairs,
      ).toHaveLength(24);
      expect(task!.status).toBe("waiting_user");
      expect((await repo.getBundle(id)).criteria).toHaveLength(1);
      await repo.updateTask(id, { status: "queued" });
    });
    const first = await service.evaluate("candidate"),
      second = await service.evaluate("candidate");
    expect(first.run.id).toBe(second.run.id);
    expect(first.run.pairs).toHaveLength(24);
    expect(engine.enqueue).toHaveBeenCalledTimes(48);
    expect(first.run.completedAt).toBeNull();
    expect(first.run.tasksetHash).toBe(tasksetHash());
    expect(mock.run).not.toHaveBeenCalled();
  });
  it("does not enqueue orphan tasks if preparation cannot persist its run", async () => {
    const { repo, engine, service } = setup();
    vi.spyOn(repo, "saveStrategyEvaluationRun").mockRejectedValueOnce(
      new Error("deliberate storage failure"),
    );
    await expect(service.evaluate("candidate")).rejects.toThrow(
      "deliberate storage failure",
    );
    expect(engine.enqueue).not.toHaveBeenCalled();
    expect(
      (await repo.listTasks()).every((t) => t.status === "waiting_user"),
    ).toBe(true);
  });
  it("recovers prepared tasks after a queue submission failure without recreating the run", async () => {
    const { repo, engine, service } = setup();
    engine.enqueue.mockRejectedValueOnce(new Error("deliberate queue failure"));
    await expect(service.evaluate("candidate")).rejects.toThrow(
      "deliberate queue failure",
    );
    expect(repo.runs.size).toBe(1);
    engine.enqueue.mockImplementation(async (id) => {
      await repo.updateTask(id, { status: "queued" });
    });
    await service.recoverPreparedTasks();
    expect((await repo.listTasks()).every((t) => t.status === "queued")).toBe(
      true,
    );
    expect(repo.runs.size).toBe(1);
  });
  it("aggregates an all-terminal run during recovery even when its final queued task was cancelled", async () => {
    const { repo, engine, service } = setup();
    const { run } = await service.evaluate("candidate");
    const ids = run.pairs.flatMap((pair) => [
      pair.baselineTaskId,
      pair.candidateTaskId,
    ]);
    for (const id of ids.slice(0, -1))
      await repo.updateTask(id, { status: "failed" });
    const finalId = ids.at(-1)!;
    await service.finished(ids[0]!);
    expect(
      (await repo.getStrategyEvaluationRun(run.id))!.completedAt,
    ).toBeNull();
    // A process interruption can happen after cancellation is persisted but before its callback runs.
    await repo.updateTask(finalId, { status: "cancelled" });
    engine.enqueue.mockClear();
    await service.recoverPreparedTasks();
    const completed = await repo.getStrategyEvaluationRun(run.id);
    expect(completed!.completedAt).toEqual(expect.any(String));
    expect(engine.enqueue).not.toHaveBeenCalled();
    expect(repo.strategies.get("candidate")!.status).toBe("candidate");
    expect(repo.strategies.get("candidate")!.evaluation).toMatchObject({
      runId: run.id,
      eligible: false,
    });
    await service.recoverPreparedTasks();
    expect((await repo.getStrategyEvaluationRun(run.id))!.completedAt).toBe(
      completed!.completedAt,
    );
  });
  it("rejects a new confirmatory run after the held-out panel was already consumed", async () => {
    const { repo, engine, service } = setup(),
      old = priorRun(repo);
    repo.runs.set(old.id, old);
    await expect(service.evaluate("candidate")).rejects.toMatchObject({
      statusCode: 409,
    });
    expect(engine.enqueue).not.toHaveBeenCalled();
  });
  it("does not create duplicate evaluations when two requests arrive concurrently", async () => {
    const { repo, engine, service } = setup();
    const [first, second] = await Promise.all([
      service.evaluate("candidate"),
      service.evaluate("candidate"),
    ]);
    expect(first.run.id).toBe(second.run.id);
    expect(repo.runs.size).toBe(1);
    expect(engine.enqueue).toHaveBeenCalledTimes(48);
  });
  it("cannot activate a candidate with no actual evaluation run", async () => {
    const { repo, service } = setup();
    await expect(
      service.activate("candidate", randomUUID()),
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(repo.strategies.get("baseline")!.status).toBe("active");
    expect(repo.strategies.get("candidate")!.status).toBe("candidate");
  });
});

