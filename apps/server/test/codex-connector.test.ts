import { randomUUID } from "node:crypto";
import { once } from "node:events";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { CodexConnectorBroker } from "../src/codex-connector/broker.js";
import {
  ConnectorRequest,
  type ConnectorRequest as RequestMessage,
  RuntimeConfiguration,
} from "../src/codex-connector/protocol.js";
import { registerCodexConnectorRoutes } from "../src/codex-connector/routes.js";

class MemorySettings {
  records = new Map<string, unknown>();
  tails = new Map<string, Promise<void>>();
  async getSetting<T>(key: string): Promise<T | null> {
    return (structuredClone(this.records.get(key)) as T) ?? null;
  }
  async setSetting(key: string, value: unknown) {
    this.records.set(key, structuredClone(value));
  }
  async withLock<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.tails.set(key, next);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (this.tails.get(key) === next) this.tails.delete(key);
    }
  }
}
const ownerA = randomUUID(),
  ownerB = randomUUID(),
  taskId = randomUUID();
const status = {
  ready: true,
  authenticated: true,
  model: "gpt-6-sol",
  version: "fixture",
  message: "已连接",
};
const configuration = {
  taskId,
  model: "gpt-6-sol",
  mcp: {
    url: `https://research.example/mcp/${taskId}`,
    bearerToken: "task-scope-test-token-1234567890",
  },
};
let repo: MemorySettings,
  broker: CodexConnectorBroker,
  app: FastifyInstance,
  address: string,
  clients: WebSocket[];
beforeEach(async () => {
  repo = new MemorySettings();
  broker = new CodexConnectorBroker(repo, { requestTimeoutMs: 1000 });
  clients = [];
  app = Fastify();
  await registerCodexConnectorRoutes(app, broker, async (request) => {
    const id = request.headers["x-test-owner"];
    if (typeof id !== "string")
      throw Object.assign(new Error("Please sign in"), { statusCode: 401 });
    return { id };
  });
  address = await app.listen({ host: "127.0.0.1", port: 0 });
});
afterEach(async () => {
  for (const client of clients) client.terminate();
  await broker.close();
  await app.close();
});
async function pair(ownerId = ownerA) {
  const issued = await app.inject({
    method: "POST",
    url: "/api/codex-connector/pairing",
    headers: { "x-test-owner": ownerId },
  });
  expect(issued.statusCode).toBe(200);
  const code = issued.json().code as string;
  const exchanged = await app.inject({
    method: "POST",
    url: "/codex-connector/pair",
    payload: { code, name: "Test device" },
  });
  expect(exchanged.statusCode).toBe(200);
  return { ...(exchanged.json() as { id: string; token: string }), code };
}
async function connect(
  token: string,
  extraHeaders: Record<string, string> = {},
) {
  const socket = new WebSocket(
    `${address.replace("http:", "ws:")}/codex-connector/socket`,
    { headers: { Authorization: `Bearer ${token}`, ...extraHeaders } },
  );
  clients.push(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
    socket.once("unexpected-response", (_request, response) => {
      response.resume();
      reject(new Error(`HTTP ${response.statusCode}`));
    });
  });
  return socket;
}
async function device(ownerId = ownerA) {
  const paired = await pair(ownerId);
  const socket = await connect(paired.token);
  socket.send(
    JSON.stringify({
      type: "hello",
      protocolVersion: 1,
      deviceName: "Test device",
      status,
      models: [{ id: "gpt-6-sol", displayName: "GPT 6 Sol" }],
    }),
  );
  await vi.waitFor(async () =>
    expect((await broker.status(ownerId)).connectors[0]?.online).toBe(true),
  );
  return { ...paired, socket };
}
function responder(
  socket: WebSocket,
  custom?: (message: RequestMessage) => unknown,
) {
  socket.on("message", (data) => {
    const message = ConnectorRequest.parse(JSON.parse(data.toString()));
    if (custom?.(message)) return;
    const result =
      message.method === "start" || message.method === "status"
        ? status
        : message.method === "models"
          ? [{ id: "gpt-6-sol" }]
          : message.method === "startThread"
            ? {
                threadId: "native-thread",
                model: "gpt-6-sol",
                modelProvider: "openai",
              }
            : message.method === "resumeThread"
              ? {
                  threadId: message.params.threadId,
                  model: "gpt-6-sol",
                  modelProvider: "openai",
                }
              : {};
    socket.send(
      JSON.stringify({ type: "response", id: message.id, ok: true, result }),
    );
  });
}
function sendEvent(
  socket: WebSocket,
  request: RequestMessage,
  sequence: number,
  text: string,
) {
  socket.send(
    JSON.stringify({
      type: "event",
      runtimeId: request.runtimeId,
      requestId: request.id,
      sequence,
      event: {
        method: "item/agentMessage/delta",
        params: { delta: text },
        threadId: "native-thread",
      },
    }),
  );
}

describe("Codex connector pairing and authorization", () => {
  it("requires account login and stores only hashes for single-use credentials", async () => {
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/codex-connector/pairing",
        })
      ).statusCode,
    ).toBe(401);
    const paired = await pair();
    const stored = JSON.stringify([...repo.records]);
    expect(stored).not.toContain(paired.code);
    expect(stored).not.toContain(paired.token);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/codex-connector/pair",
          payload: { code: paired.code },
        })
      ).statusCode,
    ).toBe(401);
    expect(await broker.authenticate(paired.token)).toMatchObject({
      id: paired.id,
      ownerId: ownerA,
    });
  });
  it("allows only one exchange when the pairing code is used concurrently", async () => {
    const { code } = await broker.createPairing(ownerA);
    const results = await Promise.allSettled([
      broker.pair(code),
      broker.pair(code),
    ]);
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
  });
  it("expires pairing codes and invalidates a superseded code", async () => {
    let now = Date.now();
    const isolated = new CodexConnectorBroker(repo, { now: () => now });
    const first = await isolated.createPairing(ownerA);
    const second = await isolated.createPairing(ownerA);
    await expect(isolated.pair(first.code)).rejects.toMatchObject({
      code: "INVALID_PAIRING_CODE",
    });
    now += 600_001;
    await expect(isolated.pair(second.code)).rejects.toMatchObject({
      code: "INVALID_PAIRING_CODE",
    });
    await isolated.close();
  });
  it("rejects browser-origin connections and invalid connector tokens before upgrade", async () => {
    const paired = await pair();
    await expect(
      connect(paired.token, { Origin: "https://untrusted.example" }),
    ).rejects.toThrow("HTTP 403");
    await expect(connect(`${paired.id}.${"x".repeat(43)}`)).rejects.toThrow(
      "HTTP 401",
    );
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/codex-connector/pair",
          headers: { origin: "https://untrusted.example" },
          payload: { code: paired.code },
        })
      ).statusCode,
    ).toBe(403);
  });
  it("isolates model discovery, selection and revocation by owner", async () => {
    const connected = await device();
    expect(await broker.models(ownerB)).toEqual([]);
    expect((await broker.models(ownerA))[0]).toMatchObject({
      id: "gpt-6-sol",
      providerId: `codex:${connected.id}`,
      hasApiKey: true,
    });
    await expect(
      broker.assertSelectable(ownerB, `codex:${connected.id}`, "gpt-6-sol"),
    ).rejects.toMatchObject({ statusCode: 422 });
    await expect(broker.revoke(ownerB, connected.id)).rejects.toMatchObject({
      statusCode: 404,
    });
    await broker.revoke(ownerA, connected.id);
    await expect(broker.authenticate(connected.token)).rejects.toMatchObject({
      statusCode: 401,
    });
    expect((await broker.status(ownerA)).connectors).toEqual([]);
  });
});

describe("remote Codex execution", () => {
  it("keeps the selected connector identity and excludes remote filesystem paths", async () => {
    const connected = await device();
    const requests: RequestMessage[] = [];
    responder(connected.socket, (message) => {
      requests.push(message);
    });
    const runtime = await broker.createRuntime(
      ownerA,
      `codex:${connected.id}`,
      configuration,
    );
    await runtime.start();
    expect(
      await runtime.startThread({
        cwd: "/cloud/data/should-not-be-forwarded",
        instructions: "Research the assigned task",
      }),
    ).toMatchObject({ modelProvider: `codex:${connected.id}` });
    expect(await runtime.resumeThread("native-thread")).toMatchObject({
      modelProvider: `codex:${connected.id}`,
    });
    expect(
      requests.find((item) => item.method === "startThread")?.params,
    ).not.toHaveProperty("options.cwd");
    expect(() =>
      RuntimeConfiguration.parse({
        ...configuration,
        executable: "arbitrary.exe",
      }),
    ).toThrow();
    expect(() =>
      RuntimeConfiguration.parse({
        ...configuration,
        mcp: {
          ...configuration.mcp,
          url: "https://research.example/mcp/another-task",
        },
      }),
    ).toThrow();
    await runtime.stop();
  });
  it("persists events in order, deduplicates replay, and resolves only after callbacks", async () => {
    const connected = await device();
    const events: string[] = [];
    responder(connected.socket, (message) => {
      if (message.method !== "runTurn") return;
      sendEvent(connected.socket, message, 1, "one");
      sendEvent(connected.socket, message, 1, "one");
      sendEvent(connected.socket, message, 2, "two");
      connected.socket.send(
        JSON.stringify({
          type: "response",
          id: message.id,
          ok: true,
          result: {
            threadId: "native-thread",
            turnId: "turn-1",
            status: "completed",
            text: "done",
          },
        }),
      );
      return true;
    });
    const runtime = await broker.createRuntime(
      ownerA,
      `codex:${connected.id}`,
      configuration,
      (event) => {
        events.push(`global:${(event.params as { delta: string }).delta}`);
      },
    );
    await runtime.start();
    const result = await runtime.runTurn({
      threadId: "native-thread",
      prompt: "Continue",
      onEvent: async (event) => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        events.push(`turn:${(event.params as { delta: string }).delta}`);
      },
    });
    events.push(result.text);
    expect(events).toEqual([
      "global:one",
      "turn:one",
      "global:two",
      "turn:two",
      "done",
    ]);
    await runtime.stop();
  });
  it("rejects a missing event sequence instead of completing an incomplete timeline", async () => {
    const connected = await device();
    responder(connected.socket, (message) => {
      if (message.method === "runTurn") {
        sendEvent(connected.socket, message, 2, "missing first event");
        return true;
      }
    });
    const runtime = await broker.createRuntime(
      ownerA,
      `codex:${connected.id}`,
      configuration,
    );
    await runtime.start();
    await expect(
      runtime.runTurn({ threadId: "native-thread", prompt: "Continue" }),
    ).rejects.toMatchObject({ code: "CONNECTOR_EVENT_GAP" });
  });
  it("cancels by request identifier before an independent review has a thread", async () => {
    const connected = await device();
    let active: RequestMessage | undefined;
    let interrupt: RequestMessage | undefined;
    responder(connected.socket, (message) => {
      if (message.method === "review") {
        active = message;
        return true;
      }
      if (message.method === "interrupt") {
        interrupt = message;
        setTimeout(
          () =>
            connected.socket.send(
              JSON.stringify({
                type: "response",
                id: active?.id,
                ok: true,
                result: {
                  threadId: "review-thread",
                  turnId: "review-turn",
                  status: "interrupted",
                  text: "",
                  model: "gpt-6-sol",
                },
              }),
            ),
          20,
        );
      }
    });
    const runtime = await broker.createRuntime(
      ownerA,
      `codex:${connected.id}`,
      configuration,
    );
    await runtime.start();
    const controller = new AbortController();
    const pending = runtime.review({
      prompt: "Independently review",
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(active).toBeDefined());
    controller.abort(new Error("User interrupted"));
    expect((await pending).status).toBe("interrupted");
    expect(interrupt?.params).toMatchObject({ requestId: active?.id });
    await runtime.stop();
  });
  it("rejects an active turn when the device disconnects and keeps it out of model selection", async () => {
    const connected = await device();
    let running = false;
    responder(connected.socket, (message) => {
      if (message.method === "runTurn") {
        running = true;
        return true;
      }
    });
    const runtime = await broker.createRuntime(
      ownerA,
      `codex:${connected.id}`,
      configuration,
    );
    await runtime.start();
    const pending = runtime.runTurn({
      threadId: "native-thread",
      prompt: "Continue",
    });
    const rejection = expect(pending).rejects.toMatchObject({
      code: "CODEX_CONNECTOR_OFFLINE",
    });
    await vi.waitFor(() => expect(running).toBe(true));
    connected.socket.terminate();
    await rejection;
    expect(await broker.models(ownerA)).toEqual([]);
    expect((await broker.status(ownerA)).connectors[0]?.online).toBe(false);
    await expect(runtime.stop()).resolves.toBeUndefined();
  });
  it("redacts task credentials from runtime errors", async () => {
    const connected = await device();
    responder(connected.socket, (message) => {
      if (message.method !== "runTurn") return;
      connected.socket.send(
        JSON.stringify({
          type: "response",
          id: message.id,
          ok: false,
          error: {
            message: `Rejected ${configuration.mcp.bearerToken}`,
            code: "NATIVE_ERROR",
            details: { echo: configuration.mcp.bearerToken },
          },
        }),
      );
      return true;
    });
    const runtime = await broker.createRuntime(
      ownerA,
      `codex:${connected.id}`,
      configuration,
    );
    await runtime.start();
    await expect(
      runtime.runTurn({ threadId: "native-thread", prompt: "Continue" }),
    ).rejects.toMatchObject({
      code: "NATIVE_ERROR",
      message: "Rejected [REDACTED]",
      details: { echo: "[REDACTED]" },
    });
    await runtime.stop();
  });
  it("does not let a late close from a replaced socket destroy the new connection", async () => {
    const first = await device();
    const closed = once(first.socket, "close");
    const second = await connect(first.token);
    second.send(
      JSON.stringify({
        type: "hello",
        protocolVersion: 1,
        deviceName: "New connection",
        status,
        models: [{ id: "gpt-6-sol" }],
      }),
    );
    await closed;
    await vi.waitFor(async () =>
      expect((await broker.status(ownerA)).connectors[0]?.name).toBe(
        "New connection",
      ),
    );
    responder(second);
    const runtime = await broker.createRuntime(
      ownerA,
      `codex:${first.id}`,
      configuration,
    );
    await runtime.start();
    expect((await runtime.startThread()).threadId).toBe("native-thread");
    await runtime.stop();
  });
  it("does not acknowledge cancellation when the native turn never terminates", async () => {
    await app.close();
    broker = new CodexConnectorBroker(repo, {
      cancelTimeoutMs: 40,
      requestTimeoutMs: 1000,
    });
    app = Fastify();
    await registerCodexConnectorRoutes(app, broker, async () => ({
      id: ownerA,
    }));
    address = await app.listen({ host: "127.0.0.1", port: 0 });
    const connected = await device();
    let running = false;
    responder(connected.socket, (message) => {
      if (message.method === "runTurn") {
        running = true;
        return true;
      }
    });
    const runtime = await broker.createRuntime(
      ownerA,
      `codex:${connected.id}`,
      configuration,
    );
    await runtime.start();
    const controller = new AbortController();
    const pending = runtime.runTurn({
      threadId: "native-thread",
      prompt: "Continue",
      signal: controller.signal,
    });
    const rejected = expect(pending).rejects.toMatchObject({
      code: "TURN_CANCEL_TIMEOUT",
    });
    await vi.waitFor(() => expect(running).toBe(true));
    controller.abort(new Error("Stop"));
    await rejected;
    expect(await broker.models(ownerA)).toEqual([]);
  });
  it("revokes an active runtime immediately and prevents later credential reuse", async () => {
    const connected = await device();
    let running = false;
    responder(connected.socket, (message) => {
      if (message.method === "runTurn") {
        running = true;
        return true;
      }
    });
    const runtime = await broker.createRuntime(
      ownerA,
      `codex:${connected.id}`,
      configuration,
    );
    await runtime.start();
    const pending = runtime.runTurn({
      threadId: "native-thread",
      prompt: "Continue",
    });
    const rejected = expect(pending).rejects.toMatchObject({
      code: "CONNECTOR_REVOKED",
    });
    await vi.waitFor(() => expect(running).toBe(true));
    await broker.revoke(ownerA, connected.id);
    await rejected;
    await expect(connect(connected.token)).rejects.toThrow("HTTP 401");
  });
  it("rejects event injection into an unassigned runtime", async () => {
    const connected = await device();
    responder(connected.socket, (message) => {
      if (message.method !== "runTurn") return;
      connected.socket.send(
        JSON.stringify({
          type: "event",
          runtimeId: randomUUID(),
          requestId: message.id,
          sequence: 1,
          event: {
            method: "item/agentMessage/delta",
            params: { delta: "foreign" },
          },
        }),
      );
      return true;
    });
    const runtime = await broker.createRuntime(
      ownerA,
      `codex:${connected.id}`,
      configuration,
    );
    await runtime.start();
    await expect(
      runtime.runTurn({ threadId: "native-thread", prompt: "Continue" }),
    ).rejects.toMatchObject({ code: "CONNECTOR_PROTOCOL_ERROR" });
  });
});
