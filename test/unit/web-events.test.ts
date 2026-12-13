import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { ConsensusClient, ProtocolError, readEvents, SessionProjection, type WebEvent } from "@consensus/web-client";
import { EventQueue, publicMessage, redactor, RunStream } from "../../src/web/events.js";
import { webFixture } from "../fixtures/web.js";

const assistant = (): AssistantMessage => ({ role: "assistant", content: [], api: "openai-completions", provider: "test", model: "mock", stopReason: "stop", timestamp: 1,
  usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });

test("事件只包含允许的正文与思考字段，agent_end 不触发 done", async () => {
  const stream = new RunStream(randomUUID(), randomUUID()), feed = stream.subscribe(() => assert.fail("unexpected overflow"));
  const message = assistant();
  stream.observe({ type: "pi", event: { type: "message_start", message } });
  const partial = assistant(); partial.content = [{ type: "thinking", thinking: "核对证据", thinkingSignature: "private-signature" }];
  stream.observe({ type: "pi", event: { type: "message_update", message: partial,
    assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "核对证据", partial } } });
  partial.content.push({ type: "text", text: "正文" });
  stream.observe({ type: "pi", event: { type: "message_update", message: partial,
    assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "正文", partial } } });
  stream.observe({ type: "pi", event: { type: "message_end", message: partial } });
  stream.observe({ type: "pi", event: { type: "agent_end", messages: [partial], willRetry: true } });
  stream.observe({ type: "pi", event: { type: "tool_execution_start", toolCallId: "tool-1", toolName: "search", args: { authorization: "private-header" } } });
  stream.observe({ type: "pi", event: { type: "tool_execution_update", toolCallId: "tool-1", toolName: "search", args: {}, partialResult: { content: [], details: { progress: { phase: "searching", message: "正在查询" }, apiKey: "private-key" } } } });
  const calculation = { material_id: "m1", execution: "succeeded", files_status: "partial", output_files: [{ name: "a.csv", status: "failed", reason: "容量不足" }], cleanup: "delete_accepted", finished: true, sandboxId: "private-sandbox" };
  stream.observe({ type: "pi", event: { type: "tool_execution_end", toolCallId: "tool-1", toolName: "search", result: { content: [{ type: "text", text: "结果" }], details: { calculation } }, isError: false, durationMs: 25 } });
  stream.finish("completed", null);
  const events: WebEvent[] = [...feed.snapshot]; for await (const event of feed.queue) events.push(event);
  assert.equal(events.filter(event => event.body.type === "done").length, 1);
  assert.equal(events.at(-1)?.body.type, "done");
  assert.ok(!JSON.stringify(events).includes("private-"));
  const projection = new SessionProjection(); for (const event of events) projection.accept(event);
  assert.deepEqual(projection.messages[0]?.blocks, [{ index: 0, channel: "thinking", text: "核对证据" }, { index: 1, channel: "text", text: "正文" }]);
  assert.equal(projection.tools[0]?.calculation?.output_files[0]?.status, "failed");
  assert.equal(projection.tools[0]?.durationMs, 25);
  assert.deepEqual(publicMessage({ role: "assistant", content: [{ type: "thinking", thinking: "secret", redacted: true, thinkingSignature: "encrypted" }] }, "id")?.blocks, []);
  const restored = new RunStream(randomUUID(), randomUUID(), redactor(["private-key"]));
  restored.seed([{ role: "toolResult", toolCallId: "old-tool", toolName: "search", content: [{ type: "text", text: "结果 private-key" }] }], null);
  const savedFrames = JSON.stringify([...restored.subscribe(() => {}).snapshot]);
  assert.equal(savedFrames.includes("private-key"), false); assert.ok(savedFrames.includes("[redacted]"));
});

test("快照捕获与实时入队没有空隙；慢连接的事件数量和字节受到限制", async () => {
  const stream = new RunStream(randomUUID(), randomUUID());
  stream.seed([{ role: "user", content: "初始" }], null);
  const feed = stream.subscribe(() => {});
  stream.notice("after_snapshot", "最新通知"); stream.finish("completed", null);
  const snapshot = [...feed.snapshot];
  assert.ok(snapshot.every(event => event.snapshot && event.sequence === 0));
  const live: WebEvent[] = []; for await (const event of feed.queue) live.push(event);
  assert.equal(live[0]?.body.type, "notice"); assert.equal(live.at(-1)?.body.type, "done");
  let overflow = 0;
  const queue = new EventQueue(() => overflow++, 50000, 2);
  queue.push(live[0]!); queue.push(live[0]!); queue.push(live[0]!);
  assert.equal(overflow, 1);
  for await (const _event of queue) assert.fail("overflow should discard queue");
  const bytes = new EventQueue(() => overflow++, 1); bytes.push(live[0]!); assert.equal(overflow, 2);
});

test("客户端处理逐字节 UTF-8 分片和 CRLF；协议版本错误停止解析", async () => {
  const stream = new RunStream(randomUUID(), randomUUID()); stream.seed([{ role: "user", content: "中文🙂" }], null); stream.finish("completed", null);
  const events = [...stream.subscribe(() => {}).snapshot];
  const wire = new TextEncoder().encode(": heartbeat\r\n\r\n" + events.map(event => `event: consensus\r\ndata: ${JSON.stringify(event)}\r\n\r\n`).join(""));
  let index = 0;
  const response = new Response(new ReadableStream<Uint8Array>({ pull(controller) { if (index < wire.length) controller.enqueue(wire.slice(index, ++index)); else controller.close(); } }), { headers: { "content-type": "text/event-stream" } });
  const received: WebEvent[] = []; for await (const event of readEvents(response)) received.push(event);
  assert.deepEqual(received, JSON.parse(JSON.stringify(events)));
  const invalid = new Response(`event: consensus\ndata: ${JSON.stringify({ ...events[0], version: 99 })}\n\n`, { headers: { "content-type": "text/event-stream" } });
  await assert.rejects(async () => { for await (const _event of readEvents(invalid)) {} }, ProtocolError);
});

test("POST 网络失败后只执行 GET；AbortSignal 仅断开读取", async () => {
  const sessionId = randomUUID(), requestId = randomUUID(), stream = new RunStream(sessionId, requestId);
  stream.finish("completed", null); const calls: string[] = [];
  const client = new ConsensusClient({ baseUrl: "https://test.example/api/v2", fetch: async (_url, init) => {
    calls.push(init?.method ?? "GET");
    if (calls.length === 1) throw new TypeError("network disconnected");
    return new Response([...stream.subscribe(() => {}).snapshot].map(event => `event: consensus\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
  } });
  for await (const _event of client.chat({ sessionId, requestId, message: "研究" })) {}
  assert.deepEqual(calls, ["POST", "GET"]);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(async () => { for await (const _event of client.events(sessionId, requestId, { signal: controller.signal })) {} }, { name: "AbortError" });
  assert.deepEqual(calls, ["POST", "GET"]);
});

test("关闭 HTTP 服务会取消正在等待审批的运行并等待保存；请求限流返回契约错误", async () => {
  const fixture = await webFixture({ policy: () => ({ action: "approve", reason: "需要授权" }) });
  const client = fixture.client(), session = await client.createSession({ selection: { mode: "auto" } });
  fixture.server.toolCalls.push({ name: "save_note", args: { title: "x", content: "y" } });
  const events: WebEvent[] = [];
  try {
    for await (const event of client.chat({ sessionId: session.sessionId, requestId: randomUUID(), message: "x" })) {
      events.push(event);
      if (event.body.type === "approval" && event.body.data.status === "pending") void fixture.app.close();
    }
    const done = events.at(-1)!.body; assert.ok(done.type === "done" && done.data.status === "cancelled");
  } finally { await fixture.close(); }
  const limited = await webFixture({}, { requestsPerMinute: 1 });
  try {
    await limited.client().preferences();
    await assert.rejects(limited.client().preferences(), (error: unknown) => error instanceof Error && "status" in error && error.status === 429);
  } finally { await limited.close(); }
});
