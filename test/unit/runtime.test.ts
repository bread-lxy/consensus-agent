import test from "node:test";
import assert from "node:assert/strict";
import { createSession } from "../../src/agent.js";
import { verifyConnection } from "../../src/models/verification.js";
import { selection, modelServer } from "../fixtures/model-server.js";

for (const api of ["openai-completions", "anthropic-messages", "openai-responses"] as const) {
  test(api + " 官方适配器流式工具往返", async () => {
    const server = modelServer();
    assert.deepEqual(await verifyConnection(selection(api), server.network), { streaming: true, toolRoundTrip: true });
    assert.equal(server.requests.length, 2);
    assert.ok(server.requests.every(r => r.body.stream === true));
    assert.ok(server.requests.every(r => JSON.stringify(r.body).includes("Consensus Agent")));
  });
}
test("没有实际工具往返时验证失败", async () => {
  const server = modelServer(); server.state.noTools = true;
  await assert.rejects(verifyConnection(selection(), server.network), { code: "MODEL_VERIFICATION_FAILED" });
});

test("两个会话的地址、凭据、设置和研究背景独立；仅加载研究工具", async () => {
  const server = modelServer();
  const a = selection(), b = selection();
  b.apiKey = "test-key-b"; b.connection.baseUrl = "https://second.example/v1";
  b.connection.profile.contextWindow = 8192;
  const firstContext = { purpose: "research-context-a" };
  const [first, second] = await Promise.all([
    createSession(a, { network: server.network, researchContext: firstContext }),
    createSession(b, { network: server.network, researchContext: { purpose: "research-context-b" } }),
  ]);
  // 创建后保留自己的背景快照，不随调用方对象的修改而变化。
  firstContext.purpose = "changed-after-creation";
  try {
    await Promise.all([first.prompt("hello"), second.prompt("hello")]);
    assert.equal(server.requests.find(r => r.url.includes("model.example"))?.headers.get("authorization"), "Bearer test-key-a");
    assert.equal(server.requests.find(r => r.url.includes("second.example"))?.headers.get("authorization"), "Bearer test-key-b");
    const firstPayload = JSON.stringify(server.requests.find(r => r.url.includes("model.example"))?.body);
    const secondPayload = JSON.stringify(server.requests.find(r => r.url.includes("second.example"))?.body);
    assert.ok(firstPayload.includes("research-context-a"));
    assert.ok(secondPayload.includes("research-context-b"));
    assert.ok(!firstPayload.includes("research-context-b"));
    assert.ok(!secondPayload.includes("research-context-a"));
    assert.ok(!firstPayload.includes("changed-after-creation"));
    for (const session of [first, second]) {
      assert.deepEqual(session.getActiveToolNames().sort(), ["read_source", "search_materials", "read_material", "save_note"].sort());
      assert.equal(session.sessionManager.getSessionFile(), undefined);
      assert.ok(session.systemPrompt.includes("Consensus Agent"));
      assert.doesNotMatch(session.systemPrompt, /coding assistant|<project_context>|<skills>|<addendum>/i);
      assert.equal(session.settingsManager.getCacheWarmingMode(), "off");
      assert.equal(session.settingsManager.getTransport(), "sse");
      assert.equal(session.settingsManager.getRetrySettings().maxRetries, 2);
      assert.equal(session.settingsManager.getProviderRetrySettings().maxRetries, 0);
    }
    assert.equal(second.settingsManager.getCompactionSettings(second.model).reserveTokens, 2048);
    assert.equal(server.requests.length, 2);
  } finally { first.dispose(); second.dispose(); }
});

test("正常请求与自动重试均经过同一个请求入口", async () => {
  const server = modelServer(); server.state.failures = 1;
  let requests = 0;
  const selected = selection(); selected.beforeRequest = async () => { requests++; };
  const session = await createSession(selected, { network: server.network });
  session.settingsManager.applyOverrides({ retry: { baseDelayMs: 1 } });
  try {
    await session.prompt("retry");
    assert.equal(requests, 2);
    const last = session.messages.findLast(m => m.role === "assistant");
    assert.equal(last?.role === "assistant" ? last.stopReason : undefined, "stop");
  } finally { session.dispose(); }
});

test("压缩调用使用相同的凭据及额度回调", async () => {
  const server = modelServer();
  let count = 0;
  const selected = selection(); selected.beforeRequest = async () => { count++; };
  const session = await createSession(selected, { network: server.network });
  try {
    await session.prompt("history ".repeat(18_000));
    await session.prompt("newer history ".repeat(10_000));
    await session.compact();
    assert.equal(count, 3);
    assert.equal(server.requests.length, 3);
    assert.ok(server.requests.every(r => r.headers.get("authorization") === "Bearer test-key-a"));
  } finally { session.dispose(); }
});

test("重试达到两次上限后停止，保留安全错误信息", async () => {
  const server = modelServer(); server.state.failures = 10;
  const session = await createSession(selection(), { network: server.network });
  session.settingsManager.applyOverrides({ retry: { baseDelayMs: 1 } });
  try {
    await session.prompt("fail");
    assert.equal(server.requests.length, 3);
    const last = session.messages.findLast(m => m.role === "assistant");
    assert.equal(last?.role === "assistant" ? last.stopReason : undefined, "error");
    assert.ok(!JSON.stringify(last).includes("test-key-a"));
  } finally { session.dispose(); }
});

test("HTTP 200 内的 SSE 错误不会泄露 Key", async () => {
  const server = modelServer(); server.state.streamError = true;
  const session = await createSession(selection("openai-responses"), { network: server.network });
  session.settingsManager.applyOverrides({ retry: { enabled: false } });
  try {
    await session.prompt("error");
    const last = session.messages.findLast(m => m.role === "assistant");
    assert.equal(last?.role === "assistant" ? last.stopReason : undefined, "error");
    assert.ok(!JSON.stringify(last).includes("test-key-a"));
  } finally { session.dispose(); }
});

test("错误工具循环不会超过两次验证请求", async () => {
  const server = modelServer(); server.state.invalidTool = true;
  await assert.rejects(verifyConnection(selection(), server.network), { code: "MODEL_VERIFICATION_FAILED" });
  assert.equal(server.requests.length, 2);
});
