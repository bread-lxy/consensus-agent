import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Repository } from "../src/db/repository.js";
import type {
  CodexRuntimeOptions,
  TurnOptions,
  TurnResult,
} from "../src/runtime/codex.js";
import {
  fixtureReview,
  MemoryRepository,
  prepareResearch,
} from "./domain-fixtures.js";

// Official runtime is replaced only to test control flow. No generated text or score here is a model result.
const mock = vi.hoisted(() => ({
  queue: {
    on: vi.fn(),
    start: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    createQueue: vi.fn(async () => undefined),
    work: vi.fn(),
    findJobs: vi.fn(async () => []),
    send: vi.fn(async () => "queued-fixture-job"),
    cancel: vi.fn(async () => undefined),
  },
  run: vi.fn(),
  review: vi.fn(),
  start: vi.fn(),
  resume: vi.fn(),
  stop: vi.fn(async () => undefined),
  runtimeOptions: [] as unknown[],
}));
vi.mock("pg-boss", () => ({
  PgBoss: vi.fn(function MockQueue() {
    return mock.queue;
  }),
}));
vi.mock("../src/runtime/index.js", () => ({
  CodexRuntime: class {
    constructor(options: unknown) {
      mock.runtimeOptions.push(options);
    }
    start = mock.start;
    stop = mock.stop;
    runTurn = mock.run;
    review = mock.review;
    async startThread() {
      return { threadId: "generator-thread", model: "fixture-generator" };
    }
    resumeThread = mock.resume;
  },
  AiSdkRuntime: class {
    constructor(options: unknown) {
      mock.runtimeOptions.push(options);
    }
    start = mock.start;
    stop = mock.stop;
    runTurn = mock.run;
    review = mock.review;
    async startThread() {
      return { threadId: "generator-thread", model: "fixture-generator" };
    }
    resumeThread = mock.resume;
  },
}));

import { ConversationService } from "../src/conversation.js";
import { type EngineOptions, ResearchEngine } from "../src/engine.js";

const options: EngineOptions = {
  databaseUrl: "postgres://unused",
  dataDir:
    process.platform === "win32"
      ? "D:/AgentData/consensus-agent/architecture-test/engine"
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
let engine: ResearchEngine | undefined;
beforeEach(() => {
  vi.clearAllMocks();
  mock.runtimeOptions.length = 0;
  mock.resume.mockImplementation(async (threadId: string) => ({
    threadId,
    model: "fixture-generator",
  }));
  mock.start.mockResolvedValue({
    ready: true,
    authenticated: true,
    model: "fixture-generator",
    version: "test-stub",
    message: "software-test-only",
  });
  mock.run.mockImplementation(
    async (args: TurnOptions): Promise<TurnResult> => ({
      threadId: args.threadId,
      turnId: randomUUID(),
      status: "completed",
      text: "Software lifecycle fixture",
    }),
  );
});
afterEach(async () => {
  await engine?.stop();
  engine = undefined;
});
async function readyFixture(
  reviewScore = 4,
  extraOptions: Partial<EngineOptions> = {},
) {
  const prepared = await prepareResearch();
  const { repo, task } = prepared;
  repo.strategies.set("baseline", {
    id: "baseline",
    name: "测试策略",
    instructions: "软件测试使用的固定研究指令。",
    status: "active",
    createdAt: "2026-11-26T00:00:00.000Z",
    parentId: null,
    rationale: "软件测试",
    evaluation: null,
  });
  mock.review.mockImplementation(async () => ({
    threadId: randomUUID(),
    turnId: randomUUID(),
    model: "fixture-reviewer",
    status: "completed",
    text: "",
    output: fixtureReview(await repo.getBundle(task.id), reviewScore),
  }));
  engine = new ResearchEngine(repo as unknown as Repository, {
    ...options,
    ...extraOptions,
  });
  await engine.start();
  // Startup recovers the fixture task. Assertions below count scheduling during the tested action.
  mock.queue.send.mockClear();
  const callback = mock.queue.work.mock.calls[0]?.[2] as (
    jobs: unknown[],
  ) => Promise<void>;
  if (!callback) throw new Error("Queue worker was not registered");
  const dispatch = () =>
    callback([
      {
        id: "job-1",
        data: { taskId: task.id },
        signal: new AbortController().signal,
      },
    ]);
  return { ...prepared, engine, dispatch };
}
describe("account RSI model selection", () => {
  it("pins the owner's default model with its official adapter and context profile", async () => {
    const ownerId = randomUUID(),
      providerId = randomUUID(),
      repo = new MemoryRepository();
    const modelAccess = {
      auto: vi.fn(async () => ({
        available: true,
        source: "custom",
        providerId,
        modelId: "account-model",
        message: "configured",
      })),
    };
    const registry = {
      getProvider: vi.fn(async () => ({
        id: providerId,
        protocol: "anthropic_messages",
        baseUrl: "https://account-model.example.test/v1",
        fullUrl: false,
        modelId: "account-model",
        enabled: true,
        status: "available",
        capabilities: { toolCalling: true },
        configuration: {
          adapter: "anthropic",
          profile: { contextWindow: 200000 },
        },
      })),
      apiKey: vi.fn(async () => "owner-test-credential"),
    };
    engine = new ResearchEngine(repo as unknown as Repository, {
      ...options,
      modelAccess: modelAccess as unknown as NonNullable<
        EngineOptions["modelAccess"]
      >,
      modelRegistry: registry as unknown as NonNullable<
        EngineOptions["modelRegistry"]
      >,
    });
    const selected = await engine.strategyModel(ownerId);
    expect(modelAccess.auto).toHaveBeenCalledWith(ownerId);
    expect(registry.getProvider).toHaveBeenCalledWith(ownerId, providerId);
    expect(registry.apiKey).toHaveBeenCalledWith(ownerId, providerId);
    expect(selected.selection).toEqual({
      mode: "explicit",
      source: "custom",
      providerId,
      modelId: "account-model",
    });
    expect(selected.connection).toMatchObject({
      protocol: "anthropic_messages",
      adapter: "anthropic",
      profile: { contextWindow: 200000 },
      model: "account-model",
      apiKey: "owner-test-credential",
    });
  });
  it("requires an explicit configured API connection instead of spending a batch of platform trial tasks", async () => {
    const ownerId = randomUUID(),
      repo = new MemoryRepository();
    engine = new ResearchEngine(repo as unknown as Repository, {
      ...options,
      defaultProvider: undefined,
      modelAccess: {
        auto: vi.fn(async () => ({
          available: true,
          source: "trial",
          providerId: "platform-trial",
          modelId: "trial-model",
        })),
      } as unknown as NonNullable<EngineOptions["modelAccess"]>,
    });
    await expect(engine.strategyModel(ownerId)).rejects.toMatchObject({
      statusCode: 503,
    });
    expect(mock.run).not.toHaveBeenCalled();
  });
});

describe("research lifecycle", () => {
  it("retains saved reports when a provider call fails", async () => {
    const { repo, task, dispatch } = await readyFixture();
    const original = (await repo.getBundle(task.id)).task.reportMarkdown;
    mock.run.mockRejectedValueOnce(new Error("upstream transport failed"));
    await dispatch();
    const result = await repo.getTask(task.id);
    expect(result!.status).toBe("failed");
    expect(result!.reportMarkdown).toBe(original);
    expect(mock.review).not.toHaveBeenCalled();
    expect(mock.stop).toHaveBeenCalled();
  });
  it("persists the runtime event and last operation in a stalled-run failure", async () => {
    const { repo, task, dispatch } = await readyFixture();
    const conversation = new ConversationService(repo as unknown as Repository);
    await conversation.acceptMessage(task.id, {
      id: randomUUID(),
      content: "请继续检查本次研究的运行状态。",
      priority: "immediate",
    });
    mock.run.mockImplementationOnce(async (args: TurnOptions) => {
      await args.onEvent?.({
        method: "runtime/noProgress",
        params: {
          command: "webSearch 具身智能产业链",
          cwd: "test-runtime-scratch",
          reason: "provider stream stopped",
        },
      } as never);
      return {
        threadId: args.threadId,
        turnId: randomUUID(),
        status: "interrupted" as const,
        text: "",
      };
    });
    await dispatch();
    expect(mock.run).toHaveBeenCalledTimes(1);
    const state = await conversation.state(task.id);
    const run = state.runs.at(-1);
    expect(run?.failure?.code).toBe("RUNTIME_NO_PROGRESS");
    expect(run?.failure?.message).toContain("连续 5 分钟没有返回事件");
    expect(run?.failure?.details?.runtimeError).toMatchObject({
      method: "runtime/noProgress",
    });
    expect(run?.failure?.details?.lastOperation).toMatchObject({
      method: "runtime/noProgress",
      command: "webSearch 具身智能产业链",
    });
  });
  it.each([
    { statusCode: 503, expected: "MODEL_PROVIDER_ERROR", retryable: true },
    { statusCode: 400, expected: "MODEL_REQUEST_ERROR", retryable: false },
    { statusCode: undefined, expected: "EXECUTION_ERROR", retryable: false },
  ])(
    "classifies upstream failures using HTTP status $statusCode",
    async ({ statusCode, expected, retryable }) => {
      const { task, conversation, dispatch } = await interactiveFixture(true);
      await conversation.acceptMessage(task.id, {
        id: randomUUID(),
        content: "解释已保存的研究结果。",
        priority: "immediate",
      });
      mock.run.mockImplementationOnce(async (args: TurnOptions) => {
        await args.onEvent?.({
          method: "error",
          params: {
            message: "Upstream pool request could not be completed",
            ...(statusCode ? { statusCode } : {}),
            requestId: "request-fixture",
          },
        } as never);
        throw Object.assign(
          new Error("Upstream pool request could not be completed"),
          { statusCode },
        );
      });
      await dispatch();
      const failure = (await conversation.state(task.id)).runs.at(-1)?.failure;
      expect(failure?.code).toBe(expected);
      expect(failure?.retryable).toBe(retryable);
      expect(failure?.details?.runtimeError).toMatchObject({
        method: "error",
        details: { requestId: "request-fixture" },
      });
    },
  );
  it("preserves progress on quota or authentication unavailability", async () => {
    const { repo, task, dispatch } = await readyFixture();
    mock.start.mockResolvedValueOnce({
      ready: false,
      authenticated: false,
      model: "fixture-generator",
      version: "test",
      message: "account quota unavailable",
    });
    await dispatch();
    const result = await repo.getTask(task.id);
    expect(result!.status).toBe("waiting_provider");
    expect(result!.reportMarkdown).not.toBe("");
    expect(mock.run).not.toHaveBeenCalled();
  });
  it("executes at most three repairs and does not confuse state revision with repair count", async () => {
    const { repo, task, dispatch } = await readyFixture(2);
    await repo.updateTask(task.id, { revision: 73 });
    await dispatch();
    expect(mock.run).toHaveBeenCalledTimes(4);
    expect(mock.review).toHaveBeenCalledTimes(4);
    const result = await repo.getTask(task.id);
    expect(result!.status).toBe("completed_with_gaps");
    expect(result!.revision).toBe(73);
    expect(
      repo.events
        .filter((e) => e.type === "assessment")
        .map((e) => e.data.correction),
    ).toEqual([0, 1, 2, 3]);
    const assessments = (await repo.getBundle(task.id)).assessments;
    expect(assessments.filter((a) => a.kind === "independent")).toHaveLength(4);
    expect(
      assessments.find((a) => a.kind === "independent")!.provenance!
        .reviewerModel,
    ).toBe("fixture-reviewer");
  });
  it("does not start work on an already cancelled queued task", async () => {
    const { repo, task, engine: running, dispatch } = await readyFixture();
    const finished = vi.fn(async (id: string) => {
      expect((await repo.getTask(id))!.status).toBe("cancelled");
    });
    running.onTaskFinished = finished;
    await repo.updateTask(task.id, { status: "queued" });
    await running.cancel(task.id);
    expect(finished).toHaveBeenCalledExactlyOnceWith(task.id);
    await dispatch();
    expect((await repo.getTask(task.id))!.status).toBe("cancelled");
    expect(mock.start).not.toHaveBeenCalled();
    expect(mock.run).not.toHaveBeenCalled();
  });
  it("cancels active work without discarding the saved report", async () => {
    const { repo, task, engine: running, dispatch } = await readyFixture();
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    mock.run.mockImplementationOnce(
      (args: TurnOptions) =>
        new Promise((_resolve, reject) => {
          entered();
          args.signal!.addEventListener(
            "abort",
            () => reject(args.signal!.reason),
            { once: true },
          );
        }),
    );
    const executing = dispatch();
    await started;
    await running.cancel(task.id);
    await executing;
    const result = await repo.getTask(task.id);
    expect(result!.status).toBe("cancelled");
    expect(result!.reportMarkdown).not.toBe("");
    expect(mock.review).not.toHaveBeenCalled();
  });
  it("aborts active work before waiting for its task lock when cancellation races rendering", async () => {
    const { repo, task, engine: running, dispatch } = await readyFixture();
    let acquired!: () => void;
    const locked = new Promise<void>((resolve) => {
      acquired = resolve;
    });
    let observedAbort = false;
    mock.run.mockImplementationOnce(async (args: TurnOptions) =>
      repo.withTaskTransaction(task.id, async () => {
        acquired();
        await new Promise<void>((resolve) =>
          args.signal?.addEventListener(
            "abort",
            () => {
              observedAbort = true;
              resolve();
            },
            { once: true },
          ),
        );
        args.signal?.throwIfAborted();
        throw new Error("Cancellation did not stop simulated rendering");
      }),
    );
    const work = dispatch();
    await locked;
    await running.cancel(task.id);
    await work;
    expect(observedAbort).toBe(true);
    expect((await repo.getTask(task.id))?.status).toBe("cancelled");
    expect(mock.review).not.toHaveBeenCalled();
  });

  it("classifies a runtime interruption as interrupted rather than a research failure", async () => {
    const { repo, task, dispatch } = await readyFixture();
    mock.run.mockImplementationOnce(async (args: TurnOptions) => ({
      threadId: args.threadId,
      turnId: "interrupted-turn",
      status: "interrupted",
      text: "",
    }));
    await dispatch();
    expect((await repo.getTask(task.id))!.status).toBe("interrupted");
  });
  it("continues a step-limited research thread and accumulates distinct author and child turns without duplicate usage", async () => {
    const { repo, task, dispatch } = await readyFixture();
    await repo.setSetting(`evaluation-task:${task.id}`, {
      model: "fixture-generator",
      budget: { maxToolCalls: 100, maxTokens: 1000, maxRevisions: 3 },
    });
    const firstTurn = randomUUID(),
      secondTurn = randomUUID(),
      childTurn = randomUUID();
    let authorThread: string | undefined;
    const emitUsage = async (
      threadId: string,
      turnId: string,
      total: Record<string, number>,
      parentThreadId?: string,
    ) => {
      const onEvent = (mock.runtimeOptions.at(-1) as CodexRuntimeOptions)
        .onEvent;
      if (!onEvent) throw new Error("Expected runtime budget callback");
      await onEvent({
        method: "thread/tokenUsage/updated",
        params: {
          threadId,
          turnId,
          ...(parentThreadId
            ? { parentThreadId, agentRole: "investigator" }
            : {}),
          tokenUsage: { total },
        },
      });
    };
    mock.run.mockImplementationOnce(async (args: TurnOptions) => {
      authorThread = args.threadId;
      const total = {
        totalTokens: 40,
        inputTokens: 30,
        outputTokens: 10,
        modelRequests: 2,
        modelSteps: 2,
        costUsd: 0.02,
        costReportedSteps: 2,
      };
      await emitUsage(args.threadId, firstTurn, {
        totalTokens: 12,
        modelRequests: 1,
        modelSteps: 1,
      });
      await emitUsage(args.threadId, firstTurn, total);
      await emitUsage(args.threadId, firstTurn, total);
      await emitUsage(
        "investigator-thread",
        childTurn,
        {
          totalTokens: 25,
          inputTokens: 20,
          outputTokens: 5,
          modelRequests: 1,
          modelSteps: 1,
          costReportedSteps: 0,
        },
        args.threadId,
      );
      await args.onEvent?.({
        method: "runtime/stepLimit",
        params: {
          threadId: args.threadId,
          turnId: firstTurn,
          stepLimit: 32,
          completedSteps: 32,
        },
      });
      throw Object.assign(new Error("Saved at model step limit"), {
        code: "AGENT_STEP_LIMIT",
        resumable: true,
      });
    });
    mock.run.mockImplementationOnce(
      async (args: TurnOptions): Promise<TurnResult> => {
        expect(args.threadId).toBe(authorThread);
        expect(args.prompt).toContain(
          "saved state and completed tool receipts",
        );
        expect((await repo.getTask(task.id))?.status).toBe("running");
        expect(mock.review).not.toHaveBeenCalled();
        await emitUsage(args.threadId, secondTurn, {
          totalTokens: 35,
          inputTokens: 25,
          outputTokens: 10,
          modelRequests: 1,
          modelSteps: 1,
          costUsd: 0.005,
          costReportedSteps: 1,
        });
        return {
          threadId: args.threadId,
          turnId: secondTurn,
          status: "completed",
          text: "Software lifecycle fixture",
        };
      },
    );
    await dispatch();
    expect(mock.run).toHaveBeenCalledTimes(2);
    expect(mock.review).toHaveBeenCalledTimes(1);
    expect((await repo.getTask(task.id))?.status).toBe("completed");
    const usage = await repo.getSetting<{
      tokens: Record<string, number>;
      modelUsage: Record<string, Record<string, number>>;
    }>(`execution-usage:${task.id}`);
    expect(usage?.tokens).toEqual({
      [firstTurn]: 40,
      [childTurn]: 25,
      [secondTurn]: 35,
    });
    expect(
      Object.values(usage?.tokens ?? {}).reduce((sum, value) => sum + value, 0),
    ).toBe(100);
    expect(usage?.modelUsage[firstTurn]).toMatchObject({
      modelRequests: 2,
      modelSteps: 2,
      inputTokens: 30,
      outputTokens: 10,
      costUsd: 0.02,
    });
    expect(usage?.modelUsage[childTurn]?.costUsd).toBeUndefined();
    expect(usage?.modelUsage[childTurn]?.costReportedSteps).toBe(0);
    expect(usage?.modelUsage[secondTurn]).toMatchObject({
      modelRequests: 1,
      modelSteps: 1,
      costUsd: 0.005,
    });
  });

  it("restores author and review usage across a provider interruption", async () => {
    const { repo, task, dispatch } = await readyFixture();
    await repo.setSetting(`evaluation-task:${task.id}`, {
      model: "fixture-generator",
      budget: { maxToolCalls: 10, maxTokens: 100, maxRevisions: 3 },
    });
    mock.run.mockImplementationOnce(async (args: TurnOptions) => {
      const runtime = mock.runtimeOptions.at(-1) as CodexRuntimeOptions;
      await runtime.onEvent!({
        method: "item/started",
        params: { item: { type: "webSearch" } },
      });
      await runtime.onEvent!({
        method: "thread/tokenUsage/updated",
        params: {
          threadId: args.threadId,
          tokenUsage: { total: { totalTokens: 60 } },
        },
      });
      return {
        threadId: args.threadId,
        turnId: "persisted-first-turn",
        status: "completed",
        text: "Software lifecycle fixture",
      };
    });
    mock.review.mockImplementationOnce(async () => {
      const runtime = mock.runtimeOptions.at(-1) as CodexRuntimeOptions;
      await runtime.onEvent!({
        method: "thread/tokenUsage/updated",
        params: {
          threadId: "independent-review-fixture",
          tokenUsage: { total: { totalTokens: 30 } },
        },
      });
      throw new Error("provider quota unavailable");
    });
    await dispatch();
    expect((await repo.getTask(task.id))!.status).toBe("waiting_provider");
    const saved = await repo.getSetting<{
      toolCalls: number;
      tokens: Record<string, number>;
      nextPass: number;
    }>(`execution-usage:${task.id}`);
    expect(saved).toMatchObject({
      toolCalls: 1,
      nextPass: 1,
      tokens: { [task.threadId!]: 60, "independent-review-fixture": 30 },
    });
    mock.run.mockImplementationOnce(async (args: TurnOptions) => {
      const runtime = mock.runtimeOptions.at(-1) as CodexRuntimeOptions;
      await runtime.onEvent!({
        method: "thread/tokenUsage/updated",
        params: {
          threadId: args.threadId,
          tokenUsage: { total: { totalTokens: 71 } },
        },
      });
      if (args.signal?.aborted) throw args.signal.reason;
      throw new Error("Restored review usage was not included in total budget");
    });
    await dispatch();
    const result = await repo.getTask(task.id);
    expect(result!.status).toBe("failed");
    expect(result!.error).toContain("预算");
    expect(mock.run).toHaveBeenCalledTimes(2);
    expect(mock.review).toHaveBeenCalledTimes(1);
    expect(await repo.getSetting(`execution-usage:${task.id}`)).toMatchObject({
      toolCalls: 1,
      nextPass: 2,
      tokens: { [task.threadId!]: 71, "independent-review-fixture": 30 },
    });
  });
  it("uses only the remaining repair pass after restart and rejects a further restart", async () => {
    const { repo, task, dispatch } = await readyFixture(2);
    await repo.setSetting(`evaluation-task:${task.id}`, {
      model: "fixture-generator",
      budget: { maxToolCalls: 10, maxTokens: 1000, maxRevisions: 3 },
    });
    await repo.setSetting(`execution-usage:${task.id}`, {
      toolCalls: 2,
      tokens: { "previous-review-thread": 20 },
      nextPass: 3,
    });
    await repo.updateTask(task.id, { status: "interrupted" });
    await dispatch();
    expect(mock.run).toHaveBeenCalledTimes(1);
    expect(mock.review).toHaveBeenCalledTimes(1);
    expect((await repo.getTask(task.id))!.status).toBe("completed_with_gaps");
    expect(
      repo.events
        .filter((e) => e.type === "assessment")
        .map((e) => e.data.correction),
    ).toEqual([3]);
    await repo.updateTask(task.id, { status: "queued" });
    await dispatch();
    expect((await repo.getTask(task.id))!.status).toBe("failed");
    expect((await repo.getTask(task.id))!.error).toContain(
      "恢复执行不能重置预算",
    );
    expect(mock.run).toHaveBeenCalledTimes(1);
    expect(mock.review).toHaveBeenCalledTimes(1);
  });
  it.each([
    { tokens: 101, tools: 0, triggers: ["tokens"] },
    { tokens: 0, tools: 11, triggers: ["toolCalls"] },
    {
      tokens: 100,
      tools: 10,
      triggers: ["tokens", "toolCalls"],
      restore: true,
    },
  ])(
    "reports actual budget dimensions and limits: $triggers",
    async ({ tokens, tools, triggers, restore }) => {
      const { repo, task, dispatch } = await readyFixture();
      await repo.setSetting(`evaluation-task:${task.id}`, {
        model: "fixture-generator",
        budget: { maxToolCalls: 10, maxTokens: 100, maxRevisions: 3 },
      });
      if (restore)
        await repo.setSetting(`execution-usage:${task.id}`, {
          tokens: { "old-turn": tokens },
          toolCalls: tools,
          nextPass: 1,
        });
      else
        mock.run.mockImplementationOnce(async (args: TurnOptions) => {
          const runtime = mock.runtimeOptions.at(-1) as CodexRuntimeOptions;
          for (let i = 0; i < tools; i++)
            await runtime.onEvent!({
              method: "item/started",
              params: { item: { id: `tool-${i}`, type: "mcpToolCall" } },
            });
          await runtime.onEvent!({
            method: "thread/tokenUsage/updated",
            params: {
              threadId: args.threadId,
              tokenUsage: { total: { totalTokens: tokens } },
            },
          });
          // Transport cancellation can return a generic interruption. The known budget reason must remain visible.
          throw new Error("研究执行已中断");
        });
      await dispatch();
      const result = await repo.getTask(task.id);
      expect(result?.status).toBe("failed");
      expect(result?.error).toContain(`令牌累计 ${tokens} / 100 tokens`);
      expect(result?.error).toContain(`工具调用 ${tools} / 10 次`);
      const failure = repo.events
        .filter((event) => event.type === "status")
        .map((event) => event.data.failure)
        .filter(Boolean)
        .at(-1);
      expect(failure).toMatchObject({
        code: "RESEARCH_BUDGET_EXCEEDED",
        retryable: false,
        details: {
          budget: {
            triggers,
            usage: { tokens, toolCalls: tools },
            limits: { tokens: 100, toolCalls: 10, researchPasses: 4 },
            resuming: Boolean(restore),
          },
        },
      });
      if (restore) {
        expect(mock.run).not.toHaveBeenCalled();
        expect(result?.error).toContain("恢复执行不能重置预算");
      }
    },
  );
  it("stops a benchmark task when actual token usage exceeds the frozen budget", async () => {
    const { repo, task, dispatch } = await readyFixture();
    await repo.setSetting(`evaluation-task:${task.id}`, {
      model: "fixture-generator",
      budget: { maxToolCalls: 10, maxTokens: 100, maxRevisions: 3 },
    });
    mock.run.mockImplementationOnce(async (args: TurnOptions) => {
      const runtime = mock.runtimeOptions.at(-1) as CodexRuntimeOptions;
      await runtime.onEvent!({
        method: "thread/tokenUsage/updated",
        params: {
          threadId: args.threadId,
          tokenUsage: { total: { totalTokens: 101 } },
        },
      });
      if (args.signal?.aborted) throw args.signal.reason;
      throw new Error("Budget was not enforced");
    });
    await dispatch();
    const result = await repo.getTask(task.id);
    expect(result!.error).toContain("预算");
    expect(result!.status).toBe("failed");
    expect(mock.review).not.toHaveBeenCalled();
  });
});

const questions = {
  title: "确认研究用途",
  reason: "研究用途会影响证据范围与交付重点。",
  questions: [
    {
      id: "purpose",
      prompt: "这次研究主要用于什么？",
      options: [
        { label: "行业判断", description: "关注供需和竞争格局" },
        { label: "公司研究", description: "关注具体公司及经营变化" },
      ],
    },
  ],
};
const planContent = {
  title: "行业需求研究计划",
  objective: "核查公开信息中的需求判断",
  scope: "截至指定日期的公开资料",
  steps: [
    {
      id: "sample",
      title: "抽样公开观点",
      description: "读取原文并检查来源是否独立",
    },
  ],
  deliverables: ["有证据引用的研究报告"],
  constraints: ["保留冻结的评估口径"],
};
async function interactiveFixture(approved = false) {
  const fixture = await readyFixture();
  const conversation = new ConversationService(
    fixture.repo as unknown as Repository,
  );
  const initial = await conversation.acceptMessage(fixture.task.id, {
    id: randomUUID(),
    content: fixture.task.question,
    priority: "immediate",
  });
  if (approved) {
    await fixture.repo.saveEntity("conversation_messages", {
      ...initial.message,
      status: "handled",
    });
    await fixture.repo.saveEntity("research_plans", {
      ...planContent,
      id: randomUUID(),
      taskId: fixture.task.id,
      runId: null,
      version: 1,
      status: "approved",
      createdAt: new Date().toISOString(),
      approvedAt: new Date().toISOString(),
      editedBy: "agent",
    });
  }
  return { ...fixture, conversation };
}
function completed(args: TurnOptions, text = "已完成这轮回复") {
  return {
    threadId: args.threadId,
    turnId: randomUUID(),
    status: "completed" as const,
    text,
  };
}

describe("durable collaborative research", () => {
  it.each([
    { type: "commandExecution", field: "command", prefix: "正在运行命令" },
    { type: "webSearch", field: "query", prefix: "正在检索公开资料" },
  ])(
    "completes research with a long $type activity and retains its operation",
    async ({ type, field, prefix }) => {
      const { repo, task, dispatch } = await interactiveFixture(true);
      await repo.setSetting(`conversation-execution:${task.id}`, {
        phase: "research",
        correction: 0,
      });
      const original = "software activity length regression ".repeat(100);
      const operationId = randomUUID();
      let emitted = false;
      mock.run.mockImplementation(async (args: TurnOptions) => {
        const emit = args.onEvent;
        if (!emit || emitted) return completed(args);
        emitted = true;
        await emit({
          method: "item/started",
          params: { item: { id: operationId, type, [field]: original } },
        });
        await emit({
          method: "item/completed",
          params: {
            item: {
              id: operationId,
              type,
              [field]: original,
              status: "completed",
            },
          },
        });
        return completed(args);
      });
      await dispatch();
      expect(emitted).toBe(true);
      expect((await repo.getTask(task.id))?.status).toBe("completed");
      const progress = repo.events.find(
        (event) =>
          event.type === "run.activity" &&
          String(event.data.activity).startsWith(prefix),
      );
      expect(progress?.data.activity).toHaveLength(1500);
      expect(String(progress?.data.activity).endsWith("…")).toBe(true);
      expect(
        repo.events.find(
          (event) =>
            event.type === "tool" && event.data.operationId === operationId,
        )?.data[field],
      ).toBe(original);
      expect(mock.review).toHaveBeenCalledTimes(1);
    },
  );

  it("waits for model analysis before creating topic-specific questions", async () => {
    const { repo, task, conversation, dispatch } = await interactiveFixture();
    await repo.updateTask(task.id, { question: "研究中国创新药出海" });
    mock.run.mockImplementationOnce(async (args: TurnOptions) => {
      expect(args.prompt).toContain("研究中国创新药出海");
      const state = await conversation.state(task.id);
      expect(state.questions).toEqual([]);
      expect(state.plans).toEqual([]);
      await conversation.ask(task.id, state.activeRunId!, {
        title: "确认创新药研究重点",
        reason: "授权交易与自主商业化需要不同的经营数据。",
        questions: [
          {
            id: "focus",
            header: "研究重点",
            prompt: "希望重点研究哪种出海方式？",
            options: [
              {
                label: "授权交易",
                description: "比较首付款、里程碑付款与交易条款。",
              },
              {
                label: "自主商业化",
                description: "比较审批、销售渠道与海外收入。",
              },
            ],
          },
        ],
      });
      return completed(args, "请确认创新药研究重点。");
    });
    await dispatch();
    expect(mock.run).toHaveBeenCalledTimes(1);
    expect((await conversation.state(task.id)).questions[0]?.title).toBe(
      "确认创新药研究重点",
    );
    expect(mock.review).not.toHaveBeenCalled();
  });

  it("lets complete requirements produce a model plan without asking questions", async () => {
    const { task, conversation, dispatch } = await interactiveFixture();
    mock.run.mockImplementationOnce(async (args: TurnOptions) => {
      const state = await conversation.state(task.id);
      await conversation.proposePlan(task.id, state.activeRunId!, planContent);
      return completed(args, "请确认研究计划。");
    });
    await dispatch();
    const state = await conversation.state(task.id);
    expect(state.questions).toEqual([]);
    expect(state.stage).toBe("awaiting_plan");
    expect(mock.run).toHaveBeenCalledTimes(1);
    expect(mock.review).not.toHaveBeenCalled();
    await dispatch();
    expect(mock.run).toHaveBeenCalledTimes(1);
  });

  it("fails after one corrective turn when a model produces no interaction tool output", async () => {
    const { repo, task, conversation, dispatch } = await interactiveFixture();
    await dispatch();
    expect(mock.run).toHaveBeenCalledTimes(2);
    expect((await repo.getTask(task.id))?.status).toBe("failed");
    const state = await conversation.state(task.id);
    expect(state.questions).toEqual([]);
    expect(state.plans).toEqual([]);
    expect(state.runs.at(-1)?.failure?.code).toBe("INTERACTION_OUTPUT_MISSING");
    expect(state.runs.at(-1)?.failure?.retryable).toBe(true);
    expect(mock.review).not.toHaveBeenCalled();
  });

  it("preserves the corrective attempt on recovery and resets it only on a user retry", async () => {
    const {
      repo,
      task,
      conversation,
      dispatch,
      engine: running,
    } = await interactiveFixture();
    mock.run.mockImplementationOnce(async (args: TurnOptions) =>
      completed(args),
    );
    mock.run.mockRejectedValueOnce(new Error("network connection interrupted"));
    await dispatch();
    expect(mock.run).toHaveBeenCalledTimes(2);
    await repo.updateTask(task.id, { status: "interrupted" });
    await dispatch();
    expect(mock.run).toHaveBeenCalledTimes(3);
    expect(mock.run.mock.calls[2]?.[0].prompt).toContain(
      "only corrective attempt",
    );
    expect((await repo.getTask(task.id))?.status).toBe("failed");
    await running.enqueue(task.id);
    mock.run.mockImplementationOnce(async (args: TurnOptions) => {
      expect(args.prompt).not.toContain("only corrective attempt");
      const state = await conversation.state(task.id);
      await conversation.proposePlan(task.id, state.activeRunId!, planContent);
      return completed(args);
    });
    await dispatch();
    expect((await conversation.state(task.id)).stage).toBe("awaiting_plan");
    expect(mock.run).toHaveBeenCalledTimes(4);
  });

  it("creates a fresh model thread after an idle conversation changes providers while retaining its prior checkpoint", async () => {
    const { repo, task, conversation, dispatch } =
      await interactiveFixture(true);
    const previousThreadId = task.threadId;
    if (!previousThreadId)
      throw new Error("Fixture requires an existing thread");
    const checkpoint = {
      version: 1,
      modelIdentity: "previous-provider-identity",
      messages: [{ role: "user", content: "Previous request" }],
      pending: [],
      updatedAt: new Date().toISOString(),
    };
    const key = `runtime-checkpoint:${task.id}:${previousThreadId}`;
    await repo.setSetting(key, checkpoint);
    await conversation.acceptMessage(task.id, {
      id: randomUUID(),
      content: "使用新选择的模型继续解释报告",
      priority: "immediate",
      model: { mode: "auto" },
    });
    mock.resume.mockRejectedValueOnce(
      Object.assign(new Error("Model checkpoint identity changed"), {
        code: "CHECKPOINT_MODEL_MISMATCH",
      }),
    );
    await dispatch();
    expect((await repo.getTask(task.id))?.status).toBe("completed");
    expect((await repo.getTask(task.id))?.threadId).toBe("generator-thread");
    expect(mock.run.mock.calls[0]?.[0].threadId).toBe("generator-thread");
    expect(await repo.getSetting(key)).toEqual(checkpoint);
    expect(
      repo.events.find((event) => event.type === "runtime.model_switched")
        ?.data,
    ).toMatchObject({ previousThreadId, threadId: "generator-thread" });
  });

  it("preserves unresolved operations and waits for the original model instead of discarding a checkpoint during a switch", async () => {
    const { repo, task, conversation, dispatch } =
      await interactiveFixture(true);
    const previousThreadId = task.threadId;
    if (!previousThreadId)
      throw new Error("Fixture requires an existing thread");
    const checkpoint = {
      version: 1,
      modelIdentity: "previous-provider-identity",
      messages: [],
      pending: [
        {
          operationId: "unconfirmed-operation",
          name: "source_fetch",
          input: { url: "https://example.org/disclosure" },
          completed: false,
        },
      ],
      updatedAt: new Date().toISOString(),
    };
    const key = `runtime-checkpoint:${task.id}:${previousThreadId}`;
    await repo.setSetting(key, checkpoint);
    await conversation.acceptMessage(task.id, {
      id: randomUUID(),
      content: "切换模型后继续研究",
      priority: "immediate",
      model: { mode: "auto" },
    });
    mock.resume.mockRejectedValueOnce(
      Object.assign(new Error("Model checkpoint identity changed"), {
        code: "CHECKPOINT_MODEL_MISMATCH",
      }),
    );
    await dispatch();
    expect(mock.run).not.toHaveBeenCalled();
    expect((await repo.getTask(task.id))?.status).toBe("waiting_provider");
    expect((await repo.getTask(task.id))?.error).toContain("切回原模型");
    expect((await repo.getTask(task.id))?.threadId).toBe(previousThreadId);
    expect(await repo.getSetting(key)).toEqual(checkpoint);
    expect(
      repo.events.some((event) => event.type === "runtime.model_switched"),
    ).toBe(false);
  });

  it("continues approved interactive research at a saved step limit before independent review", async () => {
    const { repo, task, dispatch } = await interactiveFixture(true);
    await repo.setSetting(`conversation-execution:${task.id}`, {
      phase: "research",
      correction: 0,
    });
    mock.run.mockRejectedValueOnce(
      Object.assign(new Error("Model step limit"), {
        code: "AGENT_STEP_LIMIT",
        resumable: true,
      }),
    );
    mock.run.mockImplementationOnce(async (args: TurnOptions) => {
      expect(mock.review).not.toHaveBeenCalled();
      expect(args.prompt).toContain("saved state and completed tool receipts");
      return completed(args);
    });
    await dispatch();
    expect(mock.run).toHaveBeenCalledTimes(2);
    expect(mock.run.mock.calls[0]?.[0].threadId).toBe(
      mock.run.mock.calls[1]?.[0].threadId,
    );
    expect(mock.review).toHaveBeenCalledTimes(1);
    expect((await repo.getTask(task.id))?.status).toBe("completed");
  });

  it.each(["startup", "turn-boundary"] as const)(
    "preserves cancellation racing a waiting-state write at %s",
    async (boundary) => {
      const {
        repo,
        task,
        conversation,
        engine: running,
        dispatch,
      } = await interactiveFixture();
      let armed = boundary === "startup",
        blocked = false;
      if (boundary === "startup") {
        const messageIds = (await conversation.state(task.id)).messages
          .filter((message) => message.role === "user")
          .map((message) => message.id);
        const run = await conversation.startRun(
          task.id,
          "clarification",
          messageIds,
        );
        await conversation.ask(task.id, run.id, questions);
        await conversation.finishRun(task.id, run.id, {
          status: "waiting_user",
        });
      } else {
        mock.run.mockImplementationOnce(async (args: TurnOptions) => {
          await conversation.ask(
            task.id,
            (await conversation.state(task.id)).activeRunId!,
            questions,
          );
          armed = true;
          return completed(args);
        });
      }
      let announce!: () => void, release!: () => void;
      const snapshotReady = new Promise<void>((resolve) => {
        announce = resolve;
      });
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const original = ConversationService.prototype.state;
      const spy = vi
        .spyOn(ConversationService.prototype, "state")
        .mockImplementation(async function (
          this: ConversationService,
          id: string,
        ) {
          const snapshot = await original.call(this, id);
          if (
            armed &&
            !blocked &&
            snapshot.stage === "awaiting_answers" &&
            !snapshot.activeRunId
          ) {
            blocked = true;
            announce();
            await released;
          }
          return snapshot;
        });
      try {
        const work = dispatch();
        await snapshotReady;
        await running.cancel(task.id);
        release();
        await work;
        expect((await repo.getTask(task.id))!.status).toBe("cancelled");
        if (boundary === "startup") expect(mock.start).not.toHaveBeenCalled();
      } finally {
        release();
        spy.mockRestore();
      }
    },
  );
  it("starts a fresh repair allowance when a completed report discussion changes research evidence", async () => {
    const { repo, task, conversation, dispatch } =
      await interactiveFixture(true);
    await repo.setSetting(`conversation-execution:${task.id}`, {
      phase: "complete",
      correction: 3,
      finalStatus: "completed_with_gaps",
      repairPrompt: "obsolete repair instruction",
    });
    await conversation.acceptMessage(task.id, {
      id: randomUUID(),
      content: "更新这条证据的核验结果，再检查报告。",
      priority: "immediate",
    });
    mock.run.mockImplementationOnce(async (args: TurnOptions) => {
      await repo.updateTask(task.id, {
        revision: (await repo.getTask(task.id))!.revision + 1,
      });
      return completed(args);
    });
    mock.review.mockImplementation(async () => ({
      threadId: randomUUID(),
      turnId: randomUUID(),
      model: "fixture-reviewer",
      status: "completed",
      text: "",
      output: fixtureReview(await repo.getBundle(task.id), 2),
    }));
    await dispatch();
    expect(mock.review).toHaveBeenCalledTimes(4);
    expect(mock.run).toHaveBeenCalledTimes(4);
    expect(
      repo.events
        .filter((event) => event.type === "assessment")
        .map((event) => event.data.correction),
    ).toEqual([0, 1, 2, 3]);
    expect(
      mock.run.mock.calls
        .slice(1)
        .every(
          ([args]) => !args.prompt.includes("obsolete repair instruction"),
        ),
    ).toBe(true);
  });
  it("queues unfinished work on graceful shutdown and recovers it at the next startup", async () => {
    const {
      repo,
      task,
      engine: running,
      dispatch,
    } = await interactiveFixture(true);
    await repo.setSetting(`conversation-execution:${task.id}`, {
      phase: "research",
      correction: 0,
    });
    let announce!: () => void;
    const started = new Promise<void>((resolve) => {
      announce = resolve;
    });
    mock.run.mockImplementationOnce(
      (args: TurnOptions) =>
        new Promise((resolve) => {
          announce();
          args.signal!.addEventListener(
            "abort",
            () => resolve({ ...completed(args), status: "interrupted" }),
            { once: true },
          );
        }),
    );
    const work = dispatch();
    await started;
    await running.stop();
    await work;
    expect((await repo.getTask(task.id))!.status).toBe("queued");
    engine = new ResearchEngine(repo as unknown as Repository, options);
    await engine.start();
    expect(mock.queue.send).toHaveBeenCalledWith(
      "research",
      { taskId: task.id },
      expect.anything(),
    );
  });
  it("removes active execution when runtime cleanup fails so later input can be scheduled", async () => {
    const {
      repo,
      task,
      conversation,
      engine: running,
      dispatch,
    } = await interactiveFixture(true);
    await repo.setSetting(`conversation-execution:${task.id}`, {
      phase: "complete",
      correction: 0,
      finalStatus: "completed",
    });
    await conversation.acceptMessage(task.id, {
      id: randomUUID(),
      content: "解释当前结论。",
      priority: "immediate",
    });
    mock.stop.mockRejectedValueOnce(
      new Error("runtime shutdown fixture failure"),
    );
    await expect(dispatch()).rejects.toThrow(
      "runtime shutdown fixture failure",
    );
    await conversation.acceptMessage(task.id, {
      id: randomUUID(),
      content: "继续检查相关证据。",
      priority: "immediate",
    });
    await running.receive(task.id);
    expect(mock.queue.send).toHaveBeenCalledTimes(1);
  });
  it("still stops native execution and clears active state when finishing a durable run fails", async () => {
    const {
      task,
      conversation,
      engine: running,
      dispatch,
    } = await interactiveFixture(true);
    await conversation.acceptMessage(task.id, {
      id: randomUUID(),
      content: "解释当前研究。",
      priority: "immediate",
    });
    const spy = vi
      .spyOn(ConversationService.prototype, "finishRun")
      .mockRejectedValueOnce(new Error("finish transaction fixture failure"));
    mock.run.mockRejectedValueOnce(new Error("provider quota unavailable"));
    try {
      await expect(dispatch()).rejects.toThrow(
        "finish transaction fixture failure",
      );
      expect(mock.stop).toHaveBeenCalledTimes(1);
      await running.receive(task.id);
      expect(mock.queue.send).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });
  it("starts a fresh author thread without resuming a nonexistent rollout", async () => {
    const { repo, task, conversation, dispatch } = await interactiveFixture();
    await repo.updateTask(task.id, { threadId: null, turnId: null });
    mock.resume.mockRejectedValue(new Error("no rollout found for thread id"));
    mock.run.mockImplementationOnce(async (args: TurnOptions) => {
      await conversation.ask(
        task.id,
        (await conversation.state(task.id)).activeRunId!,
        questions,
      );
      return completed(args);
    });
    await dispatch();
    expect(mock.resume).not.toHaveBeenCalled();
    expect(mock.run).toHaveBeenCalledTimes(1);
    expect((await repo.getTask(task.id))!.status).toBe("waiting_user");
  });
  it("recovers a saved question whose worker stopped before finishing the run", async () => {
    const { task, conversation, dispatch } = await interactiveFixture();
    const ids = (await conversation.state(task.id)).messages
      .filter((message) => message.role === "user")
      .map((message) => message.id);
    const run = await conversation.startRun(task.id, "clarification", ids);
    await conversation.ask(task.id, run.id, questions);
    await dispatch();
    const state = await conversation.state(task.id);
    expect(state.activeRunId).toBeNull();
    expect(state.runs.find((item) => item.id === run.id)!.status).toBe(
      "waiting_user",
    );
    expect(
      state.messages.find((message) => message.id === ids[0])!.status,
    ).toBe("handled");
    expect(mock.start).not.toHaveBeenCalled();
    expect(mock.run).not.toHaveBeenCalled();
  });
  it("preserves an immediate wake arriving after a waiting-state snapshot was read", async () => {
    const {
      task,
      conversation,
      engine: running,
      dispatch,
    } = await interactiveFixture();
    const originalState = ConversationService.prototype.state;
    let armed = false,
      blocked = false;
    let announce!: () => void, release!: () => void;
    const snapshotReady = new Promise<void>((resolve) => {
      announce = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const spy = vi
      .spyOn(ConversationService.prototype, "state")
      .mockImplementation(async function (
        this: ConversationService,
        id: string,
      ) {
        const snapshot = await originalState.call(this, id);
        if (
          armed &&
          !blocked &&
          snapshot.stage === "awaiting_answers" &&
          !snapshot.activeRunId
        ) {
          blocked = true;
          announce();
          await released;
        }
        return snapshot;
      });
    mock.run.mockImplementationOnce(async (args: TurnOptions) => {
      await conversation.ask(
        task.id,
        (await conversation.state(task.id)).activeRunId!,
        questions,
      );
      armed = true;
      return completed(args);
    });
    try {
      const work = dispatch();
      await snapshotReady;
      const accepted = await conversation.acceptMessage(task.id, {
        id: randomUUID(),
        content: "请先解释这组问题的选项。",
        priority: "immediate",
      });
      await running.receive(task.id);
      release();
      await work;
      expect(
        (await conversation.state(task.id)).messages.find(
          (message) => message.id === accepted.message.id,
        )!.status,
      ).toBe("handled");
      expect(mock.run).toHaveBeenCalledTimes(2);
    } finally {
      release();
      spy.mockRestore();
    }
  });
  it("continues unfinished research after an interrupting reply changes research records", async () => {
    const {
      repo,
      task,
      conversation,
      engine: running,
      dispatch,
    } = await interactiveFixture(true);
    await repo.setSetting(`conversation-execution:${task.id}`, {
      phase: "research",
      correction: 0,
    });
    let announce!: () => void;
    const started = new Promise<void>((resolve) => {
      announce = resolve;
    });
    mock.run.mockImplementationOnce(
      (args: TurnOptions) =>
        new Promise((resolve) => {
          announce();
          args.signal!.addEventListener(
            "abort",
            () => resolve({ ...completed(args), status: "interrupted" }),
            { once: true },
          );
        }),
    );
    mock.run.mockImplementationOnce(async (args: TurnOptions) => {
      const current = await repo.getTask(task.id);
      await repo.updateTask(task.id, { revision: current!.revision + 1 });
      return completed(args, "已更新所讨论的研究记录，继续原研究。");
    });
    const work = dispatch();
    await started;
    await conversation.acceptMessage(task.id, {
      id: randomUUID(),
      content: "修正这条数据后继续研究。",
      priority: "immediate",
    });
    await running.receive(task.id);
    await work;
    expect(mock.run).toHaveBeenCalledTimes(3);
    expect(mock.run.mock.calls[2]![0].prompt).toContain(
      "persistent finance and industry research agent",
    );
    expect((await repo.getTask(task.id))!.status).toBe("completed");
  });
  it("stops the runtime before rescheduling an unconfirmed priority interrupt", async () => {
    const {
      repo,
      task,
      conversation,
      engine: running,
      dispatch,
    } = await interactiveFixture(true);
    await repo.setSetting(`conversation-execution:${task.id}`, {
      phase: "research",
      correction: 0,
    });
    let announce!: () => void;
    const started = new Promise<void>((resolve) => {
      announce = resolve;
    });
    mock.run.mockImplementationOnce(
      (args: TurnOptions) =>
        new Promise((_resolve, reject) => {
          announce();
          args.signal!.addEventListener(
            "abort",
            () =>
              reject(
                Object.assign(new Error("Codex did not confirm cancellation"), {
                  code: "INTERRUPT_TIMEOUT",
                }),
              ),
            { once: true },
          );
        }),
    );
    const work = dispatch();
    await started;
    await conversation.acceptMessage(task.id, {
      id: randomUUID(),
      content: "请立即解释当前结论。",
      priority: "immediate",
    });
    await running.receive(task.id);
    await work;
    expect(mock.run).toHaveBeenCalledTimes(1);
    expect(mock.stop).toHaveBeenCalledTimes(1);
    expect(mock.queue.send).toHaveBeenCalledTimes(1);
    expect(mock.stop.mock.invocationCallOrder[0]!).toBeLessThan(
      mock.queue.send.mock.invocationCallOrder[0]!,
    );
    expect((await repo.getTask(task.id))!.status).toBe("queued");
  });
  it("releases the model turn as soon as a durable user question is presented", async () => {
    const { repo, task, conversation, dispatch } = await interactiveFixture();
    mock.run.mockImplementationOnce(async (args: TurnOptions) => {
      const state = await conversation.state(task.id);
      await conversation.ask(task.id, state.activeRunId!, questions);
      await args.onEvent!({
        method: "item/completed",
        params: {
          item: {
            id: randomUUID(),
            type: "mcpToolCall",
            tool: "ask_user",
            status: "completed",
          },
        },
      });
      expect(args.signal!.aborted).toBe(true);
      return { ...completed(args, ""), status: "interrupted" };
    });
    await dispatch();
    const state = await conversation.state(task.id);
    expect((await repo.getTask(task.id))!.status).toBe("waiting_user");
    expect(state.runs[0]!.status).toBe("waiting_user");
    expect(
      state.messages.some(
        (message) =>
          message.role === "assistant" && message.content.includes("问题卡片"),
      ),
    ).toBe(true);
    expect(mock.review).not.toHaveBeenCalled();
  });
  it("keeps fixed-budget evaluations preauthorized even when conversation records exist", async () => {
    const { repo, task, dispatch } = await interactiveFixture();
    await repo.setSetting(`evaluation-task:${task.id}`, {
      model: "fixture-generator",
      budget: { maxToolCalls: 10, maxTokens: 1000, maxRevisions: 3 },
    });
    await dispatch();
    expect(mock.run).toHaveBeenCalledTimes(1);
    expect(mock.review).toHaveBeenCalledTimes(1);
    expect((await repo.getTask(task.id))!.status).toBe("completed");
  });
  it("stores assistant commentary and final messages exactly once", async () => {
    const { repo, task, conversation, dispatch } =
      await interactiveFixture(true);
    await repo.setSetting(`conversation-execution:${task.id}`, {
      phase: "complete",
      correction: 0,
      finalStatus: "completed",
    });
    await conversation.acceptMessage(task.id, {
      id: randomUUID(),
      content: "解释已保存的研究报告。",
      priority: "immediate",
    });
    mock.run.mockImplementationOnce(async (args: TurnOptions) => {
      for (const [phase, text] of [
        ["commentary", "正在核对报告中的定义。"],
        ["final_answer", "报告采用已披露的销量统计口径。"],
      ]) {
        await args.onEvent!({
          method: "item/completed",
          params: {
            item: { id: randomUUID(), type: "agentMessage", text, phase },
          },
        });
      }
      return completed(args, "报告采用已披露的销量统计口径。");
    });
    await dispatch();
    const assistants = (await conversation.state(task.id)).messages.filter(
      (message) => message.role === "assistant",
    );
    expect(assistants.map((message) => message.phase)).toEqual([
      "commentary",
      "delivery",
    ]);
    expect(
      repo.events.filter((event) => event.type === "message.assistant"),
    ).toHaveLength(2);
  });
  it("persists questions without assessment and does not start a model while an answer is pending", async () => {
    const { repo, task, conversation, dispatch } = await interactiveFixture();
    mock.run.mockImplementationOnce(async (args: TurnOptions) => {
      const state = await conversation.state(task.id);
      await conversation.ask(task.id, state.activeRunId!, questions);
      return completed(
        args,
        "请在问题卡片中选择研究用途，也可以输入自己的要求。",
      );
    });
    const assessmentsBefore = (await repo.getBundle(task.id)).assessments
      .length;
    await dispatch();
    expect((await repo.getTask(task.id))!.status).toBe("waiting_user");
    expect((await conversation.state(task.id)).stage).toBe("awaiting_answers");
    expect((await repo.getBundle(task.id)).assessments).toHaveLength(
      assessmentsBefore,
    );
    expect(mock.review).not.toHaveBeenCalled();
    await dispatch();
    expect(mock.run).toHaveBeenCalledTimes(1);
    expect(mock.start).toHaveBeenCalledTimes(1);
    expect((await conversation.state(task.id)).runs[0]!.status).toBe(
      "waiting_user",
    );
  });
  it("waits for explicit plan approval after collecting the answers", async () => {
    const { repo, task, conversation, dispatch } = await interactiveFixture();
    const run = await conversation.startRun(
      task.id,
      "clarification",
      (await conversation.state(task.id)).messages
        .filter((message) => message.role === "user")
        .map((message) => message.id),
    );
    const saved = await conversation.ask(task.id, run.id, questions);
    await conversation.finishRun(task.id, run.id, { status: "waiting_user" });
    await repo.saveEntity("user_questions", {
      ...saved,
      status: "answered",
      answers: { purpose: "行业判断" },
      answeredAt: new Date().toISOString(),
      submissionId: randomUUID(),
    });
    mock.run.mockImplementationOnce(async (args: TurnOptions) => {
      const state = await conversation.state(task.id);
      await conversation.proposePlan(task.id, state.activeRunId!, planContent);
      return completed(args, "研究计划已准备好，请查看并确认。");
    });
    await dispatch();
    expect((await conversation.state(task.id)).stage).toBe("awaiting_plan");
    expect(mock.review).not.toHaveBeenCalled();
    expect(mock.run).toHaveBeenCalledTimes(1);
    await dispatch();
    expect(mock.run).toHaveBeenCalledTimes(1);
  });
  it("interrupts only the current research turn for immediate input and replies in the original author thread", async () => {
    const {
      repo,
      task,
      engine: running,
      conversation,
      dispatch,
    } = await interactiveFixture(true);
    await repo.setSetting(`conversation-execution:${task.id}`, {
      phase: "research",
      correction: 0,
    });
    let announce!: () => void;
    const started = new Promise<void>((resolve) => {
      announce = resolve;
    });
    mock.run.mockImplementationOnce(
      (args: TurnOptions) =>
        new Promise((resolve) => {
          announce();
          args.signal!.addEventListener(
            "abort",
            () => resolve({ ...completed(args), status: "interrupted" }),
            { once: true },
          );
        }),
    );
    const work = dispatch();
    await started;
    const accepted = await conversation.acceptMessage(task.id, {
      id: randomUUID(),
      content: "请解释目前采用的需求口径。",
      priority: "immediate",
    });
    await running.receive(task.id);
    await work;
    const state = await conversation.state(task.id);
    expect(
      state.messages.find((message) => message.id === accepted.message.id)!
        .status,
    ).toBe("handled");
    expect(
      state.runs.some(
        (run) => run.kind === "research" && run.status === "interrupted",
      ),
    ).toBe(true);
    expect(mock.run.mock.calls.map(([args]) => args.threadId)).toEqual([
      task.threadId,
      task.threadId,
      task.threadId,
    ]);
    expect(mock.run.mock.calls[1]![0].prompt).toContain(
      "请解释目前采用的需求口径。",
    );
    expect((await repo.getTask(task.id))!.status).toBe("completed");
    expect(
      repo.events
        .filter((event) => event.type === "status")
        .some((event) =>
          ["failed", "cancelled", "interrupted"].includes(
            String(event.data.status),
          ),
        ),
    ).toBe(false);
  });
  it("handles queued input at the next turn boundary before independent review", async () => {
    const {
      repo,
      task,
      engine: running,
      conversation,
      dispatch,
    } = await interactiveFixture(true);
    await repo.setSetting(`conversation-execution:${task.id}`, {
      phase: "research",
      correction: 0,
    });
    let announce!: () => void;
    let release!: () => void;
    let originalSignal: AbortSignal | undefined;
    const started = new Promise<void>((resolve) => {
      announce = resolve;
    });
    mock.run.mockImplementationOnce(
      (args: TurnOptions) =>
        new Promise((resolve) => {
          originalSignal = args.signal;
          release = () => resolve(completed(args));
          announce();
        }),
    );
    const work = dispatch();
    await started;
    const accepted = await conversation.acceptMessage(task.id, {
      id: randomUUID(),
      content: "本轮完成后解释同比增长率的单位。",
      priority: "queued",
    });
    await running.receive(task.id);
    expect(originalSignal!.aborted).toBe(false);
    release();
    await work;
    expect(mock.run.mock.calls[1]![0].prompt).toContain(
      accepted.message.content,
    );
    expect(mock.run.mock.invocationCallOrder[1]!).toBeLessThan(
      mock.review.mock.invocationCallOrder[0]!,
    );
    expect(mock.review.mock.calls[0]![0].prompt).not.toContain(
      accepted.message.content,
    );
  });
  it("interrupts isolated review for user input without adding that input to the reviewer prompt", async () => {
    const {
      task,
      engine: running,
      conversation,
      dispatch,
    } = await interactiveFixture(true);
    let announce!: () => void;
    const started = new Promise<void>((resolve) => {
      announce = resolve;
    });
    mock.review.mockImplementationOnce(
      (args: TurnOptions) =>
        new Promise((resolve) => {
          announce();
          args.signal!.addEventListener(
            "abort",
            () =>
              resolve({
                ...completed(args),
                status: "interrupted",
                model: "fixture-reviewer",
              }),
            { once: true },
          );
        }),
    );
    const work = dispatch();
    await started;
    const content = "请解释这份报告中的增长率口径，不要修改研究数据。";
    await conversation.acceptMessage(task.id, {
      id: randomUUID(),
      content,
      priority: "immediate",
    });
    await running.receive(task.id);
    await work;
    expect(mock.run.mock.calls[0]![0]).toMatchObject({
      threadId: task.threadId,
    });
    expect(mock.run.mock.calls[0]![0].prompt).toContain(content);
    expect(mock.review).toHaveBeenCalledTimes(2);
    for (const [args] of mock.review.mock.calls)
      expect(args.prompt).not.toContain(content);
    expect(
      (await conversation.state(task.id)).runs.some(
        (run) => run.kind === "review" && run.status === "interrupted",
      ),
    ).toBe(true);
  });
  it("answers a completed report question without repeating research or review", async () => {
    const { repo, task, conversation, dispatch } =
      await interactiveFixture(true);
    await repo.setSetting(`conversation-execution:${task.id}`, {
      phase: "complete",
      correction: 0,
      finalStatus: "completed",
    });
    await conversation.acceptMessage(task.id, {
      id: randomUUID(),
      content: "这份报告的主要局限是什么？",
      priority: "immediate",
    });
    await dispatch();
    expect(mock.run).toHaveBeenCalledTimes(1);
    expect(mock.review).not.toHaveBeenCalled();
    expect((await repo.getTask(task.id))!.status).toBe("completed");
  });
});

describe("evolution search prerequisites", () => {
  it("rejects missing account search before experimental model spending", async () => {
    engine = new ResearchEngine(
      new MemoryRepository() as unknown as Repository,
      options,
    );
    await expect(engine.assertEvolutionReady(randomUUID())).rejects.toThrow(
      "账户搜索配置服务",
    );
    const ownerId = randomUUID();
    const connection = vi.fn(async () => ({
      providers: { tavily: { enabled: true }, exa: { enabled: false } },
    }));
    engine = new ResearchEngine(
      new MemoryRepository() as unknown as Repository,
      {
        ...options,
        toolSettings: {
          connection,
        } as unknown as EngineOptions["toolSettings"],
      },
    );
    await expect(engine.assertEvolutionReady(ownerId)).rejects.toThrow(
      "搜索 API",
    );
    expect(connection).toHaveBeenCalledWith(ownerId);
  });
});

describe("independent review citation repair", () => {
  it.each([false, true])(
    "repairs an invalid reference in the same isolated reviewer (interactive=%s)",
    async (interactive) => {
      const fixture = interactive
        ? await interactiveFixture(true)
        : await readyFixture();
      const { repo, task, dispatch } = fixture;
      const bundle = await repo.getBundle(task.id);
      const originalReport = bundle.task.reportMarkdown;
      const invalid = fixtureReview(bundle);
      const unknown = randomUUID();
      invalid.criteria[0]!.evidenceIds = [unknown];
      const reviewerThread = "isolated-review-citation-repair";
      mock.review.mockResolvedValueOnce({
        threadId: reviewerThread,
        turnId: "invalid-review",
        model: "fixture-reviewer",
        status: "completed",
        text: "",
        output: invalid,
      });
      mock.run.mockImplementation(async (args: TurnOptions) => {
        if (args.threadId === reviewerThread) {
          expect(args.prompt).toContain(unknown);
          expect(args.prompt).not.toContain("programmatic");
          return {
            ...completed(args),
            output: fixtureReview(await repo.getBundle(task.id)),
          };
        }
        return completed(args);
      });
      await dispatch();
      expect((await repo.getTask(task.id))!.status).not.toBe("failed");
      const assessments = (await repo.getBundle(task.id)).assessments.filter(
        (a) => a.kind === "independent",
      );
      expect(
        assessments.some(
          (a) => a.provenance?.reviewerThreadId === reviewerThread,
        ),
      ).toBe(true);
      expect(
        assessments.flatMap((a) => a.findings.flatMap((f) => f.evidenceIds)),
      ).not.toContain(unknown);
      expect((await repo.getTask(task.id))!.reportMarkdown).toBe(
        originalReport,
      );
      expect(
        repo.events.filter((event) => event.type === "review.output_repair"),
      ).toHaveLength(1);
    },
  );

  it("stops after two correction attempts and records validation as the failed operation", async () => {
    const { repo, task, conversation, dispatch } =
      await interactiveFixture(true);
    const invalid = fixtureReview(await repo.getBundle(task.id));
    const unknown = randomUUID();
    invalid.criteria[0]!.evidenceIds = [unknown];
    const reviewerThread = "repeated-invalid-review";
    mock.review.mockResolvedValue({
      threadId: reviewerThread,
      turnId: "invalid-review",
      model: "fixture-reviewer",
      status: "completed",
      text: "",
      output: invalid,
    });
    mock.run.mockImplementation(async (args: TurnOptions) => ({
      ...completed(args),
      ...(args.threadId === reviewerThread ? { output: invalid } : {}),
    }));
    await dispatch();
    expect((await repo.getTask(task.id))!.status).toBe("failed");
    expect(
      mock.run.mock.calls.filter(([args]) => args.threadId === reviewerThread),
    ).toHaveLength(2);
    expect(
      (await repo.getBundle(task.id)).assessments.filter(
        (a) => a.kind === "independent",
      ),
    ).toEqual([]);
    const failure = (await conversation.state(task.id)).runs.at(-1)?.failure;
    expect(failure).toMatchObject({
      code: "REVIEW_UNKNOWN_EVIDENCE",
      operationLabel: "校验独立复核结果",
      details: { domainError: { unknownEvidenceIds: [unknown] } },
    });
  });
});
describe("Codex connector research execution", () => {
  it.each([
    { legacyProviderOverwrite: false, retryStartup: false },
    { legacyProviderOverwrite: true, retryStartup: false },
    { legacyProviderOverwrite: false, retryStartup: true },
  ])(
    "switches the original task through acceptMessage without resuming an API thread: %j",
    async ({ legacyProviderOverwrite, retryStartup }) => {
      const providerId = "codex:" + randomUUID(),
        ownerId = randomUUID();
      const selection = {
        mode: "explicit" as const,
        source: "builtin" as const,
        providerId,
        modelId: "gpt-6-sol",
      };
      const startThread = vi.fn(async () => ({
        threadId: "codex-author-thread",
        model: "gpt-6-sol",
        modelProvider: providerId,
      }));
      const resumeThread = vi.fn();
      const remote = {
        start: mock.start,
        stop: mock.stop,
        runTurn: mock.run,
        review: mock.review,
        startThread,
        resumeThread,
      };
      const createRuntime = vi.fn(async () => remote);
      const assertSelectable = vi.fn(async () => undefined);
      const binding = {
        providerId,
        modelId: "gpt-6-sol",
        displayName: "Codex",
        source: "codex" as const,
        selectedBy: selection,
        boundAt: new Date().toISOString(),
      };
      // Match ModelAccess.bind(): selecting the next execution provider updates
      // the task before native startup, which may fail and later be retried.
      const bind = vi.fn(async () => {
        await f.repo.updateTask(f.task.id, {
          modelBinding: binding,
          model: binding.modelId,
          modelProvider: binding.providerId,
        });
        return binding;
      });
      const connection = vi.fn();
      const f = await readyFixture(4, {
        codexConnector: {
          createRuntime,
          assertSelectable,
        } as unknown as NonNullable<EngineOptions["codexConnector"]>,
        modelAccess: {
          bind,
          connection,
          trial: { budget: { release: vi.fn(async () => undefined) } },
        } as unknown as NonNullable<EngineOptions["modelAccess"]>,
        publicOrigin: "https://research.example.test",
      });
      await f.repo.updateTask(f.task.id, {
        ownerId,
        threadId: "old-api-thread",
        model: "previous-api-model",
        modelProvider: "previous-api",
        modelBinding: {
          ...binding,
          providerId: "previous-api",
          modelId: "previous-api-model",
          source: "server",
          selectedBy: { mode: "auto" },
        },
      });
      const conversation = new ConversationService(f.repo);
      await conversation.acceptMessage(f.task.id, {
        id: randomUUID(),
        content: "使用 gpt-6-sol 完成原来的研究并保存核查结果。",
        priority: "immediate",
        model: selection,
      });
      expect(await f.repo.getTask(f.task.id)).toMatchObject({
        modelProvider: "previous-api",
        model: "previous-api-model",
        modelSelection: selection,
      });
      await f.repo.saveEntity("research_plans", {
        ...planContent,
        id: randomUUID(),
        taskId: f.task.id,
        runId: null,
        version: 1,
        status: "approved",
        createdAt: new Date().toISOString(),
        approvedAt: new Date().toISOString(),
        editedBy: "agent",
      });
      if (legacyProviderOverwrite)
        await f.repo.updateTask(f.task.id, { modelProvider: providerId });
      if (retryStartup) {
        mock.start.mockRejectedValueOnce(
          new Error("Connector disconnected during startup"),
        );
        await f.dispatch();
        expect(await f.repo.getTask(f.task.id)).toMatchObject({
          threadId: "old-api-thread",
          modelProvider: providerId,
        });
        expect(
          await f.repo.getSetting(
            `runtime-thread-provider:${f.task.id}:old-api-thread`,
          ),
        ).toBe("previous-api");
        expect(resumeThread).not.toHaveBeenCalled();
      }
      await f.dispatch();
      expect(connection).not.toHaveBeenCalled();
      expect(createRuntime).toHaveBeenCalledWith(
        ownerId,
        providerId,
        expect.objectContaining({
          taskId: f.task.id,
          model: "gpt-6-sol",
          mcp: expect.objectContaining({
            url: "https://research.example.test/mcp/" + f.task.id,
            roleTokens: expect.objectContaining({
              reviewer: expect.any(String),
            }),
          }),
        }),
        expect.any(Function),
      );
      expect(startThread).toHaveBeenCalledTimes(1);
      expect(resumeThread).not.toHaveBeenCalled();
      expect(mock.review).toHaveBeenCalled();
      const saved = (await f.repo.getTask(f.task.id))!;
      expect(saved.id).toBe(f.task.id);
      expect(saved.status).toBe("completed");
      expect(saved.modelProvider).toBe(providerId);
      expect(saved.threadId).toBe("codex-author-thread");
      expect(
        await f.repo.getSetting(
          `runtime-thread-provider:${f.task.id}:codex-author-thread`,
        ),
      ).toBe(providerId);
      expect(
        (await f.repo.getBundle(f.task.id)).assessments.some(
          (a) => a.kind === "independent",
        ),
      ).toBe(true);
      expect(
        (await conversation.state(f.task.id)).deliveries.some(
          (delivery) => delivery.kind === "report",
        ),
      ).toBe(true);
    },
  );
});

describe("missing-criteria diagnosis completion", () => {
  it.each([false, true])(
    "saves independent diagnosis once without retrying an irreversible prerequisite (interactive=%s)",
    async (interactive) => {
      const { repo, task, dispatch } = interactive
        ? await interactiveFixture(true)
        : await readyFixture();
      repo.entities.get("criteria")!.clear();
      await dispatch();
      expect(mock.review).toHaveBeenCalledTimes(1);
      expect(mock.run).toHaveBeenCalledTimes(interactive ? 0 : 1);
      expect(mock.review.mock.calls[0]![0].prompt).toContain("回顾性独立诊断");
      const bundle = await repo.getBundle(task.id);
      expect(bundle.task.status).toBe("completed_with_gaps");
      expect(bundle.criteria).toEqual([]);
      expect(
        bundle.assessments.filter((a) => a.kind === "independent"),
      ).toEqual([
        expect.objectContaining({
          passed: false,
          provenance: expect.objectContaining({ mode: "retrospective" }),
          findings: expect.arrayContaining([
            expect.objectContaining({ code: "TASK_CRITERIA_NOT_FROZEN" }),
          ]),
        }),
      ]);
    },
  );
  it.each([false, true])(
    "still repairs independent evidence defects before finishing diagnosis (interactive=%s)",
    async (interactive) => {
      const { repo, task, dispatch } = interactive
        ? await interactiveFixture(true)
        : await readyFixture();
      repo.entities.get("criteria")!.clear();
      mock.review.mockImplementationOnce(async () => ({
        threadId: randomUUID(),
        turnId: randomUUID(),
        model: "fixture-reviewer",
        status: "completed",
        text: "",
        output: fixtureReview(await repo.getBundle(task.id), 2),
      }));
      await dispatch();
      expect(mock.review).toHaveBeenCalledTimes(2);
      expect(mock.run).toHaveBeenCalledTimes(interactive ? 1 : 2);
      expect(mock.run.mock.calls.at(-1)![0].prompt).toContain(
        "Missing preregistered criteria cannot be repaired retrospectively",
      );
      expect((await repo.getTask(task.id))?.status).toBe("completed_with_gaps");
    },
  );
});
