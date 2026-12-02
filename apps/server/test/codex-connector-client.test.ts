import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import {
  CodexConnectorSession,
  type ConnectorConfig,
  pairConnector,
  readConnectorConfig,
  runConnector,
} from "../src/codex-connector/client.js";
import type {
  ConnectorClientMessage,
  ConnectorRequest,
  RuntimeConfiguration,
} from "../src/codex-connector/protocol.js";
import type { CodexRuntimeOptions, TurnOptions } from "../src/runtime/codex.js";
import { RpcError } from "../src/runtime/rpc.js";

const taskId = "383b32b5-466b-4f6b-98ab-224f385a8c23";
const runtimeId = "d7d09abf-58df-4691-a2aa-356a3a3b8a39";
const status = {
  ready: true,
  authenticated: true,
  model: "gpt-6-sol",
  version: "test",
  message: "Codex 已连接",
};
let directory: string;
let config: ConnectorConfig;
const sessions: CodexConnectorSession[] = [];
beforeEach(async () => {
  const base =
    process.platform === "win32"
      ? "D:/AgentData/consensus-agent/tmp"
      : tmpdir();
  directory = await mkdtemp(join(base, "connector-client-"));
  config = {
    version: 1,
    server: "https://research.example",
    id: randomUUID(),
    token: "test-connector-token-only-12345",
    name: "Research PC",
    executable: process.execPath,
    dataDir: directory,
  };
});
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((session) => session.close()));
  const absolute = resolve(directory);
  const allowed = resolve(
    process.platform === "win32"
      ? "D:/AgentData/consensus-agent/tmp"
      : tmpdir(),
  );
  if (
    !absolute.startsWith(allowed + (process.platform === "win32" ? "\\" : "/"))
  )
    throw new Error("Unsafe test cleanup path");
  await rm(absolute, { recursive: true, force: true });
});
function parameters(task = taskId): RuntimeConfiguration {
  return {
    taskId: task,
    model: "gpt-6-sol",
    mcp: {
      url: `https://research.example/mcp/${task}`,
      bearerToken: "test-research-token-only-12345",
      roleTokens: { reviewer: "test-reviewer-token-only-12345" },
    },
  };
}
function fakeFactory() {
  const options: CodexRuntimeOptions[] = [];
  const instances: ReturnType<typeof create>[] = [];
  function create(option: CodexRuntimeOptions) {
    const runtime = {
      start: vi.fn(async () => status),
      status: vi.fn(async () => status),
      models: vi.fn(async () => [
        { id: "gpt-6-sol", model: "gpt-6-sol", displayName: "GPT-6 Sol" },
      ]),
      startThread: vi.fn(async () => ({
        threadId: randomUUID(),
        model: "gpt-6-sol",
      })),
      resumeThread: vi.fn(async (threadId: string) => ({
        threadId,
        model: "gpt-6-sol",
      })),
      runTurn: vi.fn(async (turn: TurnOptions) => {
        await option.onEvent?.({
          method: "item/agentMessage/delta",
          threadId: turn.threadId,
          params: { delta: "研究正在继续" },
        });
        await option.onEvent?.({
          method: "item/completed",
          threadId: turn.threadId,
          params: { item: { type: "agentMessage", text: "已保存" } },
        });
        return {
          threadId: turn.threadId,
          turnId: randomUUID(),
          status: "completed" as const,
          text: "已保存",
        };
      }),
      review: vi.fn(async (_turn: Omit<TurnOptions, "threadId">) => ({
        threadId: randomUUID(),
        turnId: randomUUID(),
        status: "completed" as const,
        text: "独立核查",
        model: "gpt-6-sol",
      })),
      interrupt: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
    };
    return runtime;
  }
  return {
    options,
    instances,
    factory: (option: CodexRuntimeOptions) => {
      options.push(option);
      const runtime = create(option);
      instances.push(runtime);
      return runtime;
    },
  };
}
function harness() {
  const fake = fakeFactory();
  const messages: ConnectorClientMessage[] = [];
  const session = new CodexConnectorSession(
    config,
    (message) => messages.push(message),
    fake.factory,
  );
  sessions.push(session);
  const call = async (
    method: ConnectorRequest["method"],
    params: unknown = {},
    targetRuntime = runtimeId,
  ) => {
    const id = randomUUID();
    await session.receive({
      type: "request",
      id,
      runtimeId: targetRuntime,
      method,
      params,
    });
    return messages.find(
      (message) => message.type === "response" && message.id === id,
    ) as Extract<ConnectorClientMessage, { type: "response" }>;
  };
  return { ...fake, messages, session, call };
}

describe("local Codex connector", () => {
  it("pairs with a one-time code and persists only the connector's own credential", async () => {
    const credential = {
      id: randomUUID(),
      token: "test-pair-token-only-123456789",
    };
    const fetcher = vi.fn(
      async () => new Response(JSON.stringify(credential), { status: 200 }),
    );
    const configPath = join(directory, "config.json");
    const result = await pairConnector({
      server: config.server,
      code: "test-pair-code-only-123456789",
      name: "Research PC",
      executable: process.execPath,
      configPath,
      fetch: fetcher as typeof fetch,
    });
    expect(result).toEqual({ id: credential.id, configPath });
    expect(result).not.toHaveProperty("token");
    const saved = await readConnectorConfig(configPath);
    expect(saved.token).toBe(credential.token);
    expect(saved.dataDir).toBe(directory);
    const input = fetcher.mock.calls[0] as unknown as [URL, RequestInit];
    expect(input[0].href).toBe("https://research.example/codex-connector/pair");
    expect(JSON.parse(String(input[1].body))).toEqual({
      code: "test-pair-code-only-123456789",
      name: "Research PC",
    });
    expect(input[1].redirect).toBe("error");
    await expect(
      pairConnector({
        server: config.server,
        code: "another-pair-code-123456789",
        executable: process.execPath,
        configPath,
        fetch: fetcher as typeof fetch,
      }),
    ).rejects.toThrow("配置已存在");
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("allows only the paired service and keeps executable and paths under local control", async () => {
    const h = harness();
    const untrusted = parameters();
    untrusted.mcp.url = `https://evil.example/mcp/${taskId}`;
    const denied = await h.call("create", untrusted);
    expect(denied).toMatchObject({
      ok: false,
      error: { code: "UNTRUSTED_MCP_ORIGIN" },
    });
    expect(h.options).toHaveLength(0);
    expect(await h.call("create", parameters())).toMatchObject({ ok: true });
    expect(h.options[0]).toMatchObject({
      executable: process.execPath,
      cwd: join(directory, "runs", taskId),
      allowedMcpOrigin: config.server,
    });
    await expect(
      h.call(
        "create",
        { ...parameters(), executable: "untrusted.exe" },
        randomUUID(),
      ),
    ).rejects.toThrow();
    expect(h.options).toHaveLength(1);
  });

  it("persists task/model ownership and refuses unrelated personal Codex threads", async () => {
    const h = harness();
    await h.call("create", parameters());
    const start = await h.call("startThread", { options: {} });
    const threadId = (start.result as { threadId: string }).threadId;
    expect(
      await h.call("resumeThread", { threadId: "personal-chat", options: {} }),
    ).toMatchObject({
      ok: false,
      error: { code: "CHECKPOINT_MODEL_MISMATCH" },
    });
    expect(h.instances[0]?.resumeThread).not.toHaveBeenCalled();
    await h.session.close();
    const next = harness();
    await next.call("create", parameters());
    expect(
      await next.call("resumeThread", { threadId, options: {} }),
    ).toMatchObject({ ok: true });
    const anotherRuntime = randomUUID();
    await next.call("create", parameters(randomUUID()), anotherRuntime);
    expect(
      await next.call(
        "resumeThread",
        { threadId, options: {} },
        anotherRuntime,
      ),
    ).toMatchObject({
      ok: false,
      error: { code: "CHECKPOINT_MODEL_MISMATCH" },
    });
    expect(
      await readFile(join(directory, "threads", `${taskId}.json`), "utf8"),
    ).not.toContain("test-research-token");
  });

  it("streams each event exactly once in order under the active request and redacts task tokens", async () => {
    const h = harness();
    await h.call("create", parameters());
    const start = await h.call("startThread", { options: {} });
    const threadId = (start.result as { threadId: string }).threadId;
    const reply = await h.call("runTurn", { threadId, prompt: "继续研究" });
    const events = h.messages.filter((message) => message.type === "event");
    expect(events).toHaveLength(2);
    expect(events.map((event) => event.sequence)).toEqual([1, 2]);
    expect(events.map((event) => event.requestId)).toEqual([
      reply.id,
      reply.id,
    ]);
    expect(h.instances[0]?.runTurn.mock.calls[0]?.[0].onEvent).toBeUndefined();
    await h.options[0]?.onEvent?.({
      method: "error",
      params: {
        message: `Bearer ${config.token}`,
        token: parameters().mcp.bearerToken,
      },
    });
    expect(JSON.stringify(h.messages)).not.toContain(config.token);
    expect(JSON.stringify(h.messages)).not.toContain(
      parameters().mcp.bearerToken,
    );
  });

  it("cancels a running turn and a reviewer through their request IDs", async () => {
    const h = harness();
    await h.call("create", parameters());
    const start = await h.call("startThread", { options: {} });
    const threadId = (start.result as { threadId: string }).threadId;
    const waitForAbort = async (
      turn: Pick<TurnOptions, "signal">,
    ): Promise<never> =>
      new Promise((_resolve, reject) => {
        turn.signal?.addEventListener(
          "abort",
          () => reject(new RpcError("研究已取消", "ABORTED")),
          { once: true },
        );
      });
    h.instances[0]?.runTurn.mockImplementation(waitForAbort);
    const first = randomUUID();
    const pending = h.session.receive({
      type: "request",
      id: first,
      runtimeId,
      method: "runTurn",
      params: { threadId, prompt: "研究" },
    });
    await vi.waitFor(() =>
      expect(h.instances[0]?.runTurn).toHaveBeenCalledOnce(),
    );
    await h.call("interrupt", { requestId: first });
    await pending;
    expect(
      h.messages.find(
        (message) => message.type === "response" && message.id === first,
      ),
    ).toMatchObject({ ok: false, error: { code: "ABORTED" } });
    h.instances[0]?.review.mockImplementation(waitForAbort);
    const second = randomUUID();
    const review = h.session.receive({
      type: "request",
      id: second,
      runtimeId,
      method: "review",
      params: { prompt: "独立核查" },
    });
    await vi.waitFor(() =>
      expect(h.instances[0]?.review).toHaveBeenCalledOnce(),
    );
    await h.call("interrupt", { requestId: second });
    await review;
    expect(
      h.messages.find(
        (message) => message.type === "response" && message.id === second,
      ),
    ).toMatchObject({ ok: false, error: { code: "ABORTED" } });
  });

  it("stops task processes and aborts active work when its socket closes", async () => {
    const h = harness();
    await h.call("create", parameters());
    const start = await h.call("startThread", { options: {} });
    const threadId = (start.result as { threadId: string }).threadId;
    let turnSignal: AbortSignal | undefined;
    h.instances[0]?.runTurn.mockImplementation(
      async (turn) =>
        new Promise((_resolve, reject) => {
          turnSignal = turn.signal;
          turn.signal?.addEventListener(
            "abort",
            () => reject(new Error("disconnected")),
            { once: true },
          );
        }),
    );
    const pending = h.call("runTurn", { threadId, prompt: "研究" });
    await vi.waitFor(() => expect(turnSignal).toBeDefined());
    await h.session.close();
    await pending;
    expect(turnSignal?.aborted).toBe(true);
    expect(h.instances[0]?.stop).toHaveBeenCalledOnce();
  });

  it("uses a real WebSocket to announce available models, run a request, and reconnect after a disconnect", async () => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolveReady) =>
      server.once("listening", resolveReady),
    );
    const address = server.address();
    if (typeof address === "string" || !address)
      throw new Error("Missing test port");
    const controller = new AbortController();
    const fake = fakeFactory();
    const received: ConnectorClientMessage[] = [];
    let connections = 0;
    let helloCount = 0;
    const createdId = randomUUID();
    const finished = new Promise<void>((resolveDone, reject) => {
      server.on("connection", (socket, request) => {
        connections += 1;
        try {
          expect(request.headers.authorization).toBe(`Bearer ${config.token}`);
        } catch (error) {
          reject(error);
        }
        socket.on("message", (raw) => {
          const message = JSON.parse(raw.toString()) as ConnectorClientMessage;
          received.push(message);
          if (message.type === "hello" && message.status.ready) {
            helloCount += 1;
            if (helloCount === 1)
              socket.send(
                JSON.stringify({
                  type: "request",
                  id: createdId,
                  runtimeId,
                  method: "create",
                  params: parameters(),
                }),
              );
            else {
              controller.abort();
              resolveDone();
            }
          } else if (message.type === "response" && message.id === createdId)
            socket.close(1012, "test restart");
        });
      });
    });
    const running = runConnector(config, {
      signal: controller.signal,
      runtimeFactory: fake.factory,
      reconnectDelayMs: 10,
      socketFactory: (_url, options) =>
        new WebSocket(`ws://127.0.0.1:${address.port}`, options),
    });
    try {
      await finished;
      await running;
      expect(connections).toBe(2);
      const hello = received.find(
        (message) => message.type === "hello" && message.status.ready,
      );
      expect(hello).toMatchObject({
        status: { authenticated: true },
        models: [{ id: "gpt-6-sol", displayName: "GPT-6 Sol" }],
      });
      expect(
        fake.instances.every((instance) => instance.stop.mock.calls.length > 0),
      ).toBe(true);
    } finally {
      controller.abort();
      await running;
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>((resolveClosed) =>
        server.close(() => resolveClosed()),
      );
    }
  });
});
