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
    async resumeThread(threadId: string) {
      return { threadId, model: "fixture-generator" };
    }
  },
}));

import { type EngineOptions, ResearchEngine } from "../src/engine.js";

const options: EngineOptions = {
  databaseUrl: "postgres://unused",
  dataDir:
    process.platform === "win32"
      ? "D:/Projects/consensus-agent/evals/.cache/engine-tests"
      : tmpdir(),
  executable: "not-executed",
  origin: "http://127.0.0.1:4311",
  secret: "test-only-secret",
  concurrency: 2,
};
let engine: ResearchEngine | undefined;
beforeEach(() => {
  vi.clearAllMocks();
  mock.runtimeOptions.length = 0;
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
async function readyFixture(reviewScore = 4) {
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
  engine = new ResearchEngine(repo as unknown as Repository, options);
  await engine.start();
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
