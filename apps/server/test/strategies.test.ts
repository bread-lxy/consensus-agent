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
  connections: [] as unknown[],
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
    constructor(options: unknown) {
      mock.connections.push(options);
    }
    start = mock.start;
    stop = mock.stop;
    runTurn = mock.run;
    startThread = mock.thread;
  },
}));

import { StrategyService } from "../src/strategies.js";

// Tests verify lifecycle and prompt isolation, never model quality or measured strategy improvement.
const ownerId = "11111111-1111-4111-8111-111111111111";
const options: EngineOptions = {
  databaseUrl: "postgres://unused",
  dataDir:
    process.platform === "win32"
      ? "D:/AgentData/consensus-agent/architecture-test/strategies"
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
  mock.connections.length = 0;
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
    id: "baseline-v1",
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
    parentId: "baseline-v1",
    evaluation: null,
  };
  repo.strategies.set(baseline.id, baseline);
  repo.strategies.set(candidate.id, candidate);
  repo.settings.set("strategy-owner:" + candidate.id, ownerId);
  const engine = {
    strategyModel: vi.fn(async (_ownerId: string) => ({
      selection: {
        mode: "explicit" as const,
        source: "custom" as const,
        providerId: "account-provider",
        modelId: "fixture-generator",
      },
      connection: {
        protocol: "openai_compatible" as const,
        adapter: "openrouter" as const,
        baseUrl: "https://account-provider.example.test/v1",
        apiKey: "account-test-key",
        providerId: "account-provider",
        model: "fixture-generator",
        profile: { contextWindow: 128000 },
      },
    })),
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
    baselineStrategyId: "baseline-v1",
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
      repo.strategies.get("baseline-v1")!.instructions,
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
          ownerId,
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
    makeTask(repo, {
      question: evaluationTaskset.tasks[0]!.question,
      ownerId: randomUUID(),
      status: "completed",
      error: "FOREIGN_ACCOUNT_SECRET",
    });
    const result = await service.propose(
        "根据已有开发任务缺口提出可检验的指令改进。",
        ownerId,
      ),
      prompt = mock.run.mock.calls[0]![0].prompt as string;
    expect(prompt).toContain("DEVELOPMENT_VISIBLE");
    expect(prompt).not.toContain("HOLDOUT_TASK_SECRET");
    expect(prompt).not.toContain("FOREIGN_ACCOUNT_SECRET");
    expect(prompt).not.toContain("HOLDOUT_BASELINE_SECRET");
    expect(prompt).not.toContain("OUTDATED_SECRET");
    expect(prompt).not.toContain("OBSOLETE_RUBRIC_SCORE");
    expect(prompt).not.toContain(evaluationTaskset.tasks[12]!.question);
    expect(mock.connections[0]).toMatchObject({
      providerId: "account-provider",
      apiKey: "account-test-key",
      adapter: "openrouter",
      profile: { contextWindow: 128000 },
    });
    expect(await repo.getSetting("strategy-owner:" + result.strategy.id)).toBe(
      ownerId,
    );
    expect(result.strategy.status).toBe("candidate");
    expect(result.strategy.evaluation).toBeNull();
    expect(repo.strategies.get("baseline-v1")!.status).toBe("active");
    expect(mock.thread.mock.calls[0]?.[0]).toMatchObject({ review: true });
  });
  it("keeps proposals untested when there are no development observations", async () => {
    const { service } = setup();
    const result = await service.propose(
        "需要一个尚未验证的研究策略假设。",
        ownerId,
      ),
      prompt = JSON.parse(mock.run.mock.calls[0]![0].prompt as string);
    expect(prompt.developmentObservations).toEqual([]);
    expect(prompt.constraints).toContain("untested");
    expect(result.strategy.evaluation).toBeNull();
  });
});
describe("evaluation job preparation", () => {
  it("rejects missing account search credentials before allocating any comparison tasks", async () => {
    const { repo, engine } = setup();
    const connection = vi.fn(async () => ({
      providers: {
        tavily: { enabled: true },
        exa: { enabled: false },
        firecrawl: { enabled: false },
      },
    }));
    const service = new StrategyService(
      repo as unknown as Repository,
      engine as unknown as ResearchEngine,
      {
        ...options,
        toolSettings: { connection } as unknown as NonNullable<
          EngineOptions["toolSettings"]
        >,
      },
    );
    await expect(service.evaluate("candidate", ownerId)).rejects.toMatchObject({
      statusCode: 422,
    });
    expect(connection).toHaveBeenCalledWith(ownerId);
    expect(await repo.listTasks()).toEqual([]);
    expect(engine.enqueue).not.toHaveBeenCalled();
  });

  it("prevents another account from inspecting, evaluating or activating private candidates and runs", async () => {
    const { service } = setup(),
      stranger = randomUUID();
    expect(
      (await service.list(stranger)).map((strategy) => strategy.id),
    ).toEqual(["baseline-v1"]);
    await expect(service.evaluate("candidate", stranger)).rejects.toMatchObject(
      { statusCode: 404 },
    );
    const { run } = await service.evaluate("candidate", ownerId);
    expect(await service.runs("candidate", stranger)).toEqual([]);
    expect(
      (await service.runs("candidate", ownerId)).map((item) => item.id),
    ).toEqual([run.id]);
    await expect(service.inspect(run.id, stranger)).rejects.toMatchObject({
      statusCode: 404,
    });
    await expect(
      service.activate("candidate", run.id, stranger),
    ).rejects.toMatchObject({ statusCode: 404 });
  });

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
      expect(task).toMatchObject({
        ownerId,
        researchVersion: 2,
        interactionMode: "legacy",
        modelSelection: {
          mode: "explicit",
          source: "custom",
          providerId: "account-provider",
          modelId: "fixture-generator",
        },
      });
      expect((await repo.getBundle(id)).criteria).toHaveLength(1);
      await repo.updateTask(id, { status: "queued" });
    });
    const first = await service.evaluate("candidate", ownerId),
      second = await service.evaluate("candidate", ownerId);
    expect(first.run.id).toBe(second.run.id);
    expect(first.run.pairs).toHaveLength(24);
    expect(engine.enqueue).toHaveBeenCalledTimes(48);
    expect(first.run.completedAt).toBeNull();
    expect(engine.strategyModel).toHaveBeenCalledWith(ownerId);
    expect(await repo.getSetting("evaluation-owner:" + first.run.id)).toBe(
      ownerId,
    );
    expect(first.run.tasksetHash).toBe(tasksetHash());
    expect(mock.run).not.toHaveBeenCalled();
  });
  it("does not enqueue orphan tasks if preparation cannot persist its run", async () => {
    const { repo, engine, service } = setup();
    vi.spyOn(repo, "saveStrategyEvaluationRun").mockRejectedValueOnce(
      new Error("deliberate storage failure"),
    );
    await expect(service.evaluate("candidate", ownerId)).rejects.toThrow(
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
    await expect(service.evaluate("candidate", ownerId)).rejects.toThrow(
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
    const { run } = await service.evaluate("candidate", ownerId);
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
    await expect(service.evaluate("candidate", ownerId)).rejects.toMatchObject({
      statusCode: 409,
    });
    expect(engine.enqueue).not.toHaveBeenCalled();
  });
  it("does not create duplicate evaluations when two requests arrive concurrently", async () => {
    const { repo, engine, service } = setup();
    const [first, second] = await Promise.all([
      service.evaluate("candidate", ownerId),
      service.evaluate("candidate", ownerId),
    ]);
    expect(first.run.id).toBe(second.run.id);
    expect(repo.runs.size).toBe(1);
    expect(engine.enqueue).toHaveBeenCalledTimes(48);
  });
  it("cannot activate a candidate with no actual evaluation run", async () => {
    const { repo, service } = setup();
    await expect(
      service.activate("candidate", randomUUID(), ownerId),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(repo.strategies.get("baseline-v1")!.status).toBe("active");
    expect(repo.strategies.get("candidate")!.status).toBe("candidate");
  });
});
