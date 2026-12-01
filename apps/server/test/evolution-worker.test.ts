import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { AgentRevision, EvolutionRun } from "@consensus/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResearchEngine } from "../src/engine.js";
import type { EvolutionRepository } from "../src/evolution/repository.js";

type Child = ChildProcessWithoutNullStreams & { close(code?: number): void };
const harness = vi.hoisted(() => ({
  onPacket: undefined as
    | ((child: Child, packet: Record<string, unknown>) => void)
    | undefined,
  children: [] as Child[],
  removed: [] as string[][],
  generated: 0,
  generate: undefined as
    | ((options: Record<string, unknown>) => Promise<unknown>)
    | undefined,
}));
vi.mock("node:child_process", async () => {
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");
  return {
    execFile: (
      _file: string,
      args: string[],
      _options: unknown,
      callback: (error: null, stdout: string, stderr: string) => void,
    ) => {
      harness.removed.push(args);
      callback(null, "", "");
    },
    spawn: () => {
      const child = new EventEmitter() as Child;
      Object.assign(child, {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        killed: false,
      });
      let closed = false;
      child.close = (code = 0) => {
        if (closed) return;
        closed = true;
        child.stdout.push(null);
        child.stderr.push(null);
        queueMicrotask(() => child.emit("close", code));
      };
      child.kill = vi.fn(() => {
        Object.assign(child, { killed: true });
        child.close(-1);
        return true;
      });
      child.stdin.on("data", (chunk) =>
        harness.onPacket?.(child, JSON.parse(String(chunk))),
      );
      harness.children.push(child);
      return child;
    },
  };
});
vi.mock("../src/runtime/model-factory.js", () => ({
  createModel: (
    _connection: unknown,
    options: { beforeRequest(): Promise<void> },
  ) => options,
  effectiveOutputTokens: (_connection: unknown, value: number) => value,
}));
vi.mock("ai", async (original) => {
  const real = await original<typeof import("ai")>();
  return {
    ...real,
    generateText: async (options: Record<string, unknown>) => {
      await (
        options.model as { beforeRequest?(): Promise<void> }
      ).beforeRequest?.();
      harness.generated++;
      return harness.generate
        ? harness.generate(options)
        : {
            text: "Software fixture response",
            totalUsage: { totalTokens: 5 },
            response: {
              messages: [
                { role: "assistant", content: "Software fixture response" },
              ],
            },
          };
    },
  };
});

import { generateText } from "ai";
import { modelConfigurationHash } from "../src/evolution/models.js";
import { EvolutionWorker } from "../src/evolution/worker.js";

function emit(child: Child, method: string, params: unknown, id?: number) {
  child.stdout.push(
    JSON.stringify({
      jsonrpc: "2.0",
      method,
      params,
      ...(id === undefined ? {} : { id }),
    }) + "\n",
  );
}
type PrivateWorker = {
  container(
    input: Record<string, unknown>,
    handler: (
      method: string,
      params: unknown,
      id: string,
      signal: AbortSignal,
    ) => Promise<unknown>,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<unknown>;
};
function isolated() {
  const worker = new EvolutionWorker({
    store: {} as EvolutionRepository,
    engine: {} as ResearchEngine,
  });
  return worker as unknown as PrivateWorker;
}
const input = { mode: "task", limits: { modelRequests: 1, toolCalls: 1 } };
function fixture() {
  const ownerId = randomUUID(),
    runId = randomUUID();
  const connection = {
    providerId: "fixture-provider",
    model: "fixture-model",
    apiKey: "software-fixture",
    baseUrl: "https://example.org",
    protocol: "openai_compatible" as const,
  };
  const binding = {
    selection: { mode: "auto" as const },
    providerId: connection.providerId,
    modelId: connection.model,
    configurationHash: modelConfigurationHash(connection),
  };
  const run: EvolutionRun = {
    id: runId,
    ownerId,
    version: 0,
    objective: "Software fixture",
    mode: "recursive",
    status: "running",
    phase: "propose",
    baselineRevisionId: randomUUID(),
    incumbentRevisionId: randomUUID(),
    models: { research: binding, improver: binding, reviewer: binding },
    tasksetVersion: "fixture",
    tasksetHash: "a".repeat(64),
    evaluatorVersion: "fixture",
    budget: {
      maxGenerations: 2,
      candidatesPerGeneration: 1,
      maxModelRequests: 20,
      maxTokens: 10000,
      maxToolCalls: 20,
      maxWallTimeMinutes: 1,
      maxRevisions: 1,
    },
    usage: { modelRequests: 0, tokens: 0, toolCalls: 0, elapsedMs: 0 },
    generation: 0,
    candidates: [],
    confirmation: null,
    metaEvaluation: null,
    experienceIds: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    startedAt: new Date().toISOString(),
    completedAt: null,
    error: null,
    pauseReason: null,
  };
  const parent: AgentRevision = {
    id: randomUUID(),
    ownerId,
    parentId: null,
    name: "Software fixture",
    rationale: "Software fixture",
    instructions: "Software fixture",
    artifacts: [
      { path: "task_agent.py", content: "# task fixture" },
      { path: "meta_agent.py", content: "# meta fixture" },
    ],
    contentHash: "b".repeat(64),
    upstreamCommit: "a".repeat(40),
    status: "baseline",
    createdAt: new Date().toISOString(),
    sourceRunId: null,
    generation: 0,
    approval: null,
  };
  const settings = new Map<string, unknown>(),
    receipts = new Set<string>(),
    elapsed = new Map<string, number>();
  let failSettlement = false;
  const store = {
    repo: {
      getSetting: async <T>(key: string) =>
        structuredClone(settings.get(key) ?? null) as T | null,
      setSetting: async (key: string, value: unknown) => {
        settings.set(key, structuredClone(value));
      },
    },
    getRun: async () => structuredClone(run),
    elapsed: async (_owner: string, _run: string, key: string) =>
      elapsed.get(key) ?? 0,
    recordElapsed: async (
      _owner: string,
      _run: string,
      key: string,
      total: number,
    ) => {
      elapsed.set(key, Math.max(elapsed.get(key) ?? 0, total));
    },
    consumeUsage: async (
      _owner: string,
      _run: string,
      key: string,
      delta: Partial<EvolutionRun["usage"]>,
    ) => {
      if (receipts.has(key)) return;
      receipts.add(key);
      for (const field of [
        "modelRequests",
        "tokens",
        "toolCalls",
        "elapsedMs",
      ] as const)
        run.usage[field] += delta[field] ?? 0;
    },
    recordUsage: async (
      _owner: string,
      _run: string,
      key: string,
      delta: Partial<EvolutionRun["usage"]>,
    ) => {
      if (failSettlement) {
        failSettlement = false;
        throw new Error("Settlement fixture interruption");
      }
      if (receipts.has(key)) return;
      receipts.add(key);
      for (const field of [
        "modelRequests",
        "tokens",
        "toolCalls",
        "elapsedMs",
      ] as const)
        run.usage[field] += delta[field] ?? 0;
    },
  };
  const engine = {
    strategyModel: async () => ({ selection: binding.selection, connection }),
  };
  const worker = new EvolutionWorker({
    store: store as unknown as EvolutionRepository,
    engine: engine as unknown as ResearchEngine,
  });
  const proposal = () =>
    worker.propose({
      run,
      parent,
      meta: parent,
      experiences: [],
      developmentFeedback: [],
      invocationId: "fixture",
    });
  const complete = (child: Child) => {
    emit(child, "worker.result", {
      status: "ok",
      artifacts: parent.artifacts,
      upstreamCommit: parent.upstreamCommit,
      usage: { modelRequests: 999, tokens: 999, toolCalls: 999 },
    });
    child.close();
  };
  harness.onPacket = (child, packet) => {
    if (packet.mode)
      emit(
        child,
        "model.complete",
        { messages: [{ role: "user", content: "fixture" }], maxTokens: 20 },
        1,
      );
    else if (packet.id === 1)
      emit(
        child,
        "tool.admit",
        { name: "bash", arguments: { command: "pwd" } },
        2,
      );
    else complete(child);
  };
  return {
    run,
    parent,
    settings,
    elapsed,
    proposal,
    complete,
    failSettlement: () => {
      failSettlement = true;
    },
  };
}
beforeEach(() => {
  harness.onPacket = undefined;
  harness.children = [];
  harness.removed = [];
  harness.generated = 0;
  harness.generate = undefined;
});
afterEach(() => vi.useRealTimers());
describe("host-enforced evolution worker boundaries", () => {
  it("removes a container that emitted a result before corrupting the protocol", async () => {
    harness.onPacket = (child, packet) => {
      if (!packet.mode) return;
      emit(child, "worker.result", { status: "ok", upstreamCommit: "fixture" });
      child.stdout.push("invalid JSON\n");
    };
    await expect(
      isolated().container(input, async () => ({})),
    ).rejects.toThrow();
    expect(harness.children[0]?.killed).toBe(true);
    expect(
      harness.removed.some((args) => args[0] === "rm" && args[1] === "-f"),
    ).toBe(true);
  });
  it("enforces model request limits in the host even if candidate code bypasses its local counter", async () => {
    const handler = vi.fn(async () => ({}));
    harness.onPacket = (child, packet) => {
      emit(child, "model.complete", {}, packet.mode ? 1 : 2);
    };
    await expect(isolated().container(input, handler)).rejects.toThrow(
      "宿主模型请求上限",
    );
    expect(handler).toHaveBeenCalledTimes(1);
  });
  it("denies local tool admissions in research mode", async () => {
    const handler = vi.fn(async () => ({ allowed: true }));
    harness.onPacket = (child) =>
      emit(child, "tool.admit", { name: "bash", arguments: {} }, 1);
    await expect(isolated().container(input, handler)).rejects.toThrow("无权");
    expect(handler).not.toHaveBeenCalled();
  });
  it("aborts the outstanding model request when the container deadline expires", async () => {
    let aborted = false;
    harness.onPacket = (child, packet) => {
      if (packet.mode) emit(child, "model.complete", {}, 1);
    };
    harness.generate = async (options) =>
      new Promise((_resolve, reject) => {
        const signal = options.abortSignal as AbortSignal;
        signal.addEventListener(
          "abort",
          () => {
            aborted = true;
            reject(signal.reason);
          },
          { once: true },
        );
      });
    await expect(
      isolated().container(
        input,
        async (_method, _params, _id, signal) =>
          generateText({
            model: {} as never,
            prompt: "fixture",
            abortSignal: signal,
          }),
        undefined,
        30,
      ),
    ).rejects.toThrow("时间上限");
    expect(aborted).toBe(true);
    expect(harness.children[0]?.killed).toBe(true);
  });
  it("preserves structured Python errors without requiring a success manifest", async () => {
    harness.onPacket = (child) => {
      emit(child, "worker.result", {
        status: "error",
        error: { code: "Fixture", message: "Actual fixture failure" },
      });
      child.close();
    };
    await expect(isolated().container(input, async () => ({}))).rejects.toThrow(
      "Actual fixture failure",
    );
  });
});
describe("durable proposal accounting", () => {
  it("charges each admitted local tool once and ignores candidate-reported accounting", async () => {
    const { run, proposal, elapsed } = fixture();
    const result = await proposal();
    expect(run.usage).toMatchObject({
      modelRequests: 1,
      tokens: 5,
      toolCalls: 1,
    });
    expect(result.usage.toolCalls).toBe(1);
    expect(elapsed.size).toBe(1);
  });
  it("settles a saved response after restart without repeating the provider request", async () => {
    const { run, proposal, failSettlement, settings } = fixture();
    failSettlement();
    await expect(proposal()).rejects.toThrow("Settlement fixture interruption");
    expect(
      [...settings.values()].some(
        (value) => (value as { state?: string }).state === "responded",
      ),
    ).toBe(true);
    await proposal();
    expect(harness.generated).toBe(1);
    expect(run.usage).toMatchObject({
      modelRequests: 1,
      tokens: 5,
      toolCalls: 1,
    });
  });
  it("never automatically reissues a request with an uncertain remote outcome", async () => {
    const { proposal } = fixture();
    harness.generate = async () => {
      throw new Error("Network fixture interruption");
    };
    await expect(proposal()).rejects.toThrow("Network fixture interruption");
    harness.generate = undefined;
    await expect(proposal()).rejects.toThrow("结果不确定");
    expect(harness.generated).toBe(1);
  });
  it("keeps identical prompts at different request ordinals as separate intentional calls", async () => {
    const { run, proposal, complete } = fixture();
    harness.onPacket = (child, packet) => {
      if (packet.mode || packet.id === 1)
        emit(
          child,
          "model.complete",
          { messages: [{ role: "user", content: "same fixture" }] },
          packet.mode ? 1 : 2,
        );
      else complete(child);
    };
    await proposal();
    expect(harness.generated).toBe(2);
    expect(run.usage).toMatchObject({
      modelRequests: 2,
      tokens: 10,
      toolCalls: 0,
    });
  });
});
describe("research-loop failure accounting", () => {
  it("emits known usage before a failed checkpoint and handles all rejected result promises", async () => {
    const { parent, complete } = fixture();
    harness.onPacket = (child, packet) => {
      if (packet.mode)
        emit(
          child,
          "model.complete",
          { messages: [{ role: "user", content: "fixture" }] },
          1,
        );
      else complete(child);
    };
    const worker = new EvolutionWorker({
      store: {} as EvolutionRepository,
      engine: {} as ResearchEngine,
    });
    const result = await worker.researchLoop(parent)({
      model: {} as never,
      system: "Software fixture",
      messages: [],
      tools: {},
      signal: new AbortController().signal,
      maxSteps: 1,
      maxOutputTokens: 20,
      checkpoint: async () => {
        throw new Error("Checkpoint fixture failure");
      },
    });
    const observed: unknown[] = [];
    await expect(
      (async () => {
        for await (const item of result.fullStream) observed.push(item);
      })(),
    ).rejects.toThrow("Checkpoint fixture failure");
    expect(observed).toContainEqual({
      type: "finish-step",
      usage: { totalTokens: 5 },
    });
    await expect(result.text).rejects.toThrow("Checkpoint fixture failure");
    await expect(result.finishReason).rejects.toThrow(
      "Checkpoint fixture failure",
    );
    await expect(result.responseMessages).rejects.toThrow(
      "Checkpoint fixture failure",
    );
    expect(harness.children.at(-1)?.killed).toBe(true);
  });
});
