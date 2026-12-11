import test from "node:test";
import assert from "node:assert/strict";
import { createSession } from "../../src/agent.js";
import { verifyConnection } from "../../src/models/verification.js";
import type { ModelRequestEvent } from "../../src/models/runtime.js";
import { ResearchSessionService } from "../../src/sessions/service.js";
import { MemoryFileStore } from "../../src/research/file-store.js";
import { MemorySessionStore } from "../fixtures/session-store.js";
import { modelServer, selection } from "../fixtures/model-server.js";

for (const api of ["openai-completions", "openai-responses", "anthropic-messages"] as const) {
  test(api + "：HTTP 监控覆盖错误与连接验证，观测抛出异常不影响请求", async () => {
    const server = modelServer(), events: ModelRequestEvent[] = [];
    const selected = selection(api); selected.apiKey = "test-long-key-".repeat(30);
    await verifyConnection(selected, { ...server.network,
      send: async (request, addresses) => {
        const response = await server.network.send!(request, addresses);
        response.headers.set("x-request-id", selected.apiKey);
        return response;
      },
      observe: event => { events.push(event); throw new Error("sink unavailable"); },
    });
    assert.equal(events.length, 2); assert.ok(events.every(event => event.status === 200));
    assert.equal(new Set(events.map(event => event.requestId)).size, 2);
    assert.doesNotMatch(JSON.stringify(events), /test-key-a/);
    assert.doesNotMatch(JSON.stringify(events), /test-long-key/);
    assert.ok(events.every(event => event.headers?.["x-request-id"] === "[redacted]"));
  });
}

test("真实 Pi：429 只告警一次，重试与压缩继续走统一监控", async () => {
  const server = modelServer(), store = new MemorySessionStore();
  const service = new ResearchSessionService({ store, files: new MemoryFileStore(), network: server.network });
  const handle = await service.create(selection());
  const statuses: number[] = [], retries: string[] = []; let alerts = 0;
  handle.session.settingsManager.applyOverrides({ retry: { baseDelayMs: 1 } });
  handle.subscribe(event => {
    if (event.type === "alert") alerts++;
    if (event.type === "model_request" && event.event.status) statuses.push(event.event.status);
    if (event.type === "pi" && event.event.type.startsWith("auto_retry_")) retries.push(event.event.type);
  });
  try {
    server.state.status = 429; server.state.failures = 2;
    const run = await handle.prompt("监控测试");
    assert.equal(run.status, "completed"); assert.equal(alerts, 1);
    assert.deepEqual(statuses, [429, 429, 200]);
    assert.ok(retries.includes("auto_retry_start")); assert.ok(retries.includes("auto_retry_end"));
    assert.equal(run.used.modelRequests, 3);
  } finally { await handle.close(); }
  const standalone = modelServer(), observed: ModelRequestEvent[] = [];
  const session = await createSession(selection(), { network: { ...standalone.network, observe: event => observed.push(event) } });
  try {
    await session.prompt("history ".repeat(18_000)); await session.prompt("newer history ".repeat(10_000)); await session.compact();
    assert.equal(observed.length, 3); assert.ok(observed.every(event => event.status === 200));
  } finally { session.dispose(); }
});

test("运行时限取消审批等待，硬请求额度不发送额外付费请求", async () => {
  const server = modelServer(), store = new MemorySessionStore();
  const service = new ResearchSessionService({ store, files: new MemoryFileStore(), network: server.network, policy: () => ({ action: "approve", reason: "确认" }) });
  const handle = await service.create(selection());
  try {
    server.toolCalls.push({ name: "save_note", args: { title: "test", content: "test" } });
    const cancelled = await handle.prompt("test", { hardLimits: { maxDurationMs: 50 } });
    assert.equal(cancelled.status, "cancelled"); assert.equal(cancelled.reason, "运行时限已到");
  } finally { await handle.close(); }
  const another = new ResearchSessionService({ store, files: new MemoryFileStore(), network: server.network });
  const limited = await another.create(selection());
  const before = server.requests.length;
  server.toolCalls.push({ name: "save_note", args: { title: "once", content: "test" } });
  try {
    const run = await limited.prompt("test", { hardLimits: { modelRequests: 1 } });
    assert.equal(run.status, "cancelled"); assert.equal(server.requests.length - before, 1);
    assert.equal(limited.state.exportState(limited.scope).materials.length, 1);
  } finally { await limited.close(); }
});
