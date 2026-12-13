import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ConsensusClient, ProtocolError, SessionProjection, type WebEvent } from "../../packages/web-client/src/index.js";
import { RunStream, redactor } from "../../src/web/events.js";

const snapshot = (stream: RunStream) => { const feed = stream.subscribe(() => assert.fail("overflow")); const events = [...feed.snapshot]; feed.close(); return events; };
const wire = (events: WebEvent[]) => new Response(events.map(event => `event: consensus\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
const collect = async (input: AsyncIterable<WebEvent>) => { const result: WebEvent[] = []; for await (const event of input) result.push(event); return result; };

test("操作和研究运行分别恢复，嵌套活动快照不随随后事件变化，终态统一错误", async () => {
  const sessionId = randomUUID(), requestId = randomUUID(), stream = new RunStream(sessionId, requestId, undefined, false, "compact");
  const run = { id: "previous", prompt: "旧研究", status: "completed" as const, startedAt: "2026-12-13T00:00:00Z", used: { modelRequests: 1, toolCalls: 0, calculations: 0 }, limits: {}, hardLimits: {} };
  stream.seed([], run);
  stream.observe({ type: "pi", event: { type: "compaction_start", reason: "manual" } });
  stream.observe({ type: "pi", event: { type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 1000, errorMessage: "temporary" } });
  const feed = stream.subscribe(() => {});
  stream.observe({ type: "pi", event: { type: "auto_retry_end", attempt: 1, success: false } });
  const error = { code: "COMPACTION_FAILED", message: "压缩未完成", requestId };
  stream.finish("failed", run, error);
  const before = new SessionProjection(); for (const event of feed.snapshot) before.accept(event);
  assert.deepEqual(before.operation, { requestId, kind: "compact", status: "active" });
  assert.equal(before.run?.status, "completed"); assert.equal(before.activity.retry?.attempt, 1); assert.equal(before.activity.compaction?.reason, "manual");
  for await (const event of feed.queue) before.accept(event);
  assert.equal(before.operation?.status, "failed"); assert.deepEqual(before.activity, {}); assert.deepEqual(before.error, error);
  const restored = new SessionProjection(); for (const event of snapshot(stream)) restored.accept(event);
  assert.deepEqual(restored.error, error); assert.deepEqual(restored.operation, before.operation); assert.deepEqual(restored.activity, {});
});

test("压缩错误清理敏感内容，自动告警保留到同类再次开始，手动不产生自动告警", async () => {
  const stream = new RunStream(randomUUID(), randomUUID(), redactor(["private-key"]), false, "chat"), feed = stream.subscribe(() => {});
  stream.observe({ type: "pi", event: { type: "compaction_start", reason: "threshold" } });
  stream.observe({ type: "pi", event: { type: "compaction_end", reason: "threshold", result: undefined, aborted: false, willRetry: false, errorMessage: "provider private-key failed" } });
  stream.finish("completed", null);
  const events = [...feed.snapshot]; for await (const event of feed.queue) events.push(event);
  const end = events.find(event => event.body.type === "compaction" && event.body.data.phase === "end")!;
  assert.equal(end.body.type, "compaction"); if (end.body.type === "compaction") { assert.equal(end.body.data.hasResult, false); assert.equal(end.body.data.errorMessage, "provider [redacted] failed"); }
  assert.equal(JSON.stringify(events).includes("private-key"), false);
  const restored = new SessionProjection(); for (const event of snapshot(stream)) restored.accept(event);
  assert.match(restored.notices["compaction_error:threshold"]!, /provider \[redacted\] failed/); assert.deepEqual(restored.activity, {});
  const next = new RunStream(randomUUID(), randomUUID(), undefined, false, "chat"); next.seed([], null, [], [], restored.notices);
  next.observe({ type: "pi", event: { type: "compaction_start", reason: "overflow" } });
  assert.ok(next.state.notices["compaction_error:threshold"]);
  next.observe({ type: "pi", event: { type: "compaction_start", reason: "threshold" } });
  assert.equal(next.state.notices["compaction_error:threshold"], undefined);
  next.observe({ type: "pi", event: { type: "compaction_end", reason: "manual", result: undefined, aborted: false, willRetry: false, errorMessage: "manual failure" } });
  assert.equal(next.state.notices["compaction_error:manual"], undefined);
});

test("客户端经过终态快照仅用GET接续下一请求，后续断线仍读取新请求", async () => {
  const sessionId = randomUUID(), first = randomUUID(), second = randomUUID();
  const compact = new RunStream(sessionId, first, undefined, false, "compact"); compact.finish("completed", null, undefined, second);
  const chat = new RunStream(sessionId, second, undefined, false, "chat"); chat.finish("completed", null);
  const calls: { method: string; path: string }[] = [];
  const client = new ConsensusClient({ baseUrl: "https://test.example/api/v2", fetch: async (input, init) => {
    calls.push({ method: init!.method!, path: String(input) });
    if (calls.length === 1) throw new TypeError("post response lost");
    if (calls.length === 2) return wire(snapshot(compact));
    if (calls.length === 3) throw new TypeError("handoff connection lost");
    return wire(snapshot(chat));
  } });
  const events = await collect(client.compact(sessionId, first));
  assert.deepEqual(calls.map(call => call.method), ["POST", "GET", "GET", "GET"]);
  assert.ok(calls[1]!.path.endsWith(`requestId=${first}`)); assert.ok(calls.slice(2).every(call => call.path.endsWith(`requestId=${second}`)));
  assert.deepEqual(events.filter(event => event.body.type === "done").map(event => event.requestId), [first, second]);
});

test("接续不得绕过会话/请求校验或形成请求环，旧快照仍可解析", async () => {
  const sessionId = randomUUID(), first = randomUUID(), second = randomUUID();
  const stream = new RunStream(sessionId, first, undefined, false, "compact"); stream.finish("completed", null, undefined, first);
  const client = new ConsensusClient({ baseUrl: "https://test.example/api/v2", fetch: async () => wire(snapshot(stream)) });
  await assert.rejects(collect(client.events(sessionId, first)), ProtocolError);
  const a = new RunStream(sessionId, first, undefined, false, "compact"); a.finish("completed", null, undefined, second);
  let calls = 0;
  const mismatch = new ConsensusClient({ baseUrl: "https://test.example/api/v2", fetch: async () => wire(snapshot(calls++ ? new RunStream(randomUUID(), second) : a)) });
  await assert.rejects(collect(mismatch.events(sessionId, first)), ProtocolError);
  const old = new RunStream(sessionId, null); old.finish("completed", null);
  const events = snapshot(old).map(event => event.body.type === "snapshot" ? { ...event, body: { ...event.body, data: { phase: event.body.data.phase, run: null } } } : event);
  const projection = new SessionProjection(); for (const event of events) projection.accept(event);
  assert.equal(projection.operation, null); assert.deepEqual(projection.activity, {}); assert.equal(projection.done?.status, "completed");
});

test("终态接续前的主动断开不发新请求，重复实时事件不改变阶段", async () => {
  const sessionId = randomUUID(), first = randomUUID(), second = randomUUID(), stop = new AbortController();
  const stream = new RunStream(sessionId, first, undefined, false, "compact"); stream.finish("completed", null, undefined, second);
  let calls = 0;
  const client = new ConsensusClient({ baseUrl: "https://test.example/api/v2", fetch: async () => { calls++; return wire(snapshot(stream)); } });
  await assert.rejects(async () => { for await (const event of client.compact(sessionId, first, { signal: stop.signal })) if (event.body.type === "done") stop.abort(); }, { name: "AbortError" });
  assert.equal(calls, 1);
  const live = new RunStream(sessionId, first, undefined, false, "chat"), feed = live.subscribe(() => {}), projection = new SessionProjection();
  for (const event of feed.snapshot) projection.accept(event);
  live.observe({ type: "pi", event: { type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 100, errorMessage: "retry" } });
  live.observe({ type: "alert", code: "MODEL_RATE_LIMITED", connectionId: randomUUID() });
  live.observe({ type: "pi", event: { type: "auto_retry_end", attempt: 1, success: true } });
  live.finish("completed", null);
  const events = []; for await (const event of feed.queue) { events.push(event); projection.accept(event); }
  const start = events.find(event => event.body.type === "retry")!;
  projection.accept(start);
  assert.deepEqual(projection.activity, {}); assert.equal(projection.notices.rate_limit, undefined);
  live.observe({ type: "pi", event: { type: "compaction_start", reason: "threshold" } });
  assert.deepEqual(live.state.activity, {});
});

test("已有自动压缩告警在成功结果后清除，未报错的空结果不冒充失败", () => {
  const stream = new RunStream(randomUUID(), randomUUID(), undefined, false, "chat");
  stream.seed([], null, [], [], { "compaction_error:threshold": "旧告警" });
  stream.observe({ type: "pi", event: { type: "compaction_end", reason: "threshold", result: { summary: "已保存摘要", firstKeptEntryId: "entry", tokensBefore: 100 }, aborted: false, willRetry: false } });
  assert.equal(stream.state.notices["compaction_error:threshold"], undefined);
  stream.observe({ type: "pi", event: { type: "compaction_end", reason: "overflow", result: undefined, aborted: false, willRetry: false } });
  assert.equal(stream.state.notices["compaction_error:overflow"], undefined);
});
