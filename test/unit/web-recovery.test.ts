import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ApiError, type WebEvent } from "@consensus/web-client";
import { webFixture } from "../fixtures/web.js";
import { ownerA } from "../fixtures/model-server.js";

async function collect(events: AsyncIterable<WebEvent>) { const result: WebEvent[] = []; for await (const event of events) result.push(event); return result; }

test("终局写入单次失败后恢复，下一请求可执行且旧请求不重放", async () => {
  const f = await webFixture();
  try {
    const c = f.client(), { sessionId } = await c.createSession({ selection: { mode: "auto" } });
    const update = f.webStore.update.bind(f.webStore); let failed = false;
    f.webStore.update = async request => {
      if (!failed && request.status !== "active") { failed = true; throw new Error("transient write failure"); }
      await update(request);
    };
    const input = { sessionId, requestId: randomUUID(), message: "第一轮" };
    const events = await collect(c.chat(input));
    assert.equal(events.at(-1)?.body.type, "done");
    assert.equal((await f.webStore.request({ ownerId: ownerA, sessionId }, input.requestId))?.status, "completed");
    const count = f.server.requests.length;
    await collect(c.chat(input)); assert.equal(f.server.requests.length, count);
    await collect(c.chat({ sessionId, requestId: randomUUID(), message: "第二轮" }));
    assert.equal(f.server.requests.length, count + 1);
  } finally { await f.close(); }
});

test("连续终局保存失败期间不启动新模型，恢复数据库后自动补存", async () => {
  const f = await webFixture();
  try {
    const c = f.client(), { sessionId } = await c.createSession({ selection: { mode: "auto" } });
    const update = f.webStore.update.bind(f.webStore); let unavailable = true;
    f.webStore.update = async request => { if (unavailable && request.status !== "active") throw new Error("temporarily unavailable"); await update(request); };
    const input = { sessionId, requestId: randomUUID(), message: "保存失败的研究" };
    await collect(c.chat(input)); const count = f.server.requests.length;
    const restored = await collect(c.events(sessionId));
    const done = restored.at(-1)?.body; assert.ok(done?.type === "done" && done.data.status === "completed");
    await collect(c.chat(input)); assert.equal(f.server.requests.length, count);
    await assert.rejects(collect(c.chat({ sessionId, requestId: randomUUID(), message: "暂时不能开始" })), (e: unknown) => e instanceof ApiError && e.status === 503);
    assert.equal(f.server.requests.length, count);
    unavailable = false;
    await collect(c.chat({ sessionId, requestId: randomUUID(), message: "恢复后开始" }));
    assert.equal(f.server.requests.length, count + 1);
  } finally { await f.close(); }
});

function deferred() { let resolve!: () => void; const promise = new Promise<void>(yes => { resolve = yes; }); return { promise, resolve }; }
async function compactFixture() {
  const f = await webFixture(); const c = f.client();
  const { sessionId } = await c.createSession({ selection: { mode: "auto" } });
  await collect(c.chat({ sessionId, requestId: randomUUID(), message: "history ".repeat(14000) }));
  await collect(c.chat({ sessionId, requestId: randomUUID(), message: "recent ".repeat(17000) }));
  const original = f.research.open.bind(f.research), gate = deferred();
  f.research.open = async (...args) => {
    const handle = await original(...args), compact = handle.session.compact.bind(handle.session);
    handle.session.compact = async (...options) => { await gate.promise; return compact(...options); };
    return handle;
  };
  return { f, c, sessionId, gate };
}

test("压缩消息持久排队后自动交接，优先级、撤回、重复请求与断线接续均保留", async () => {
  const { f, c, sessionId, gate } = await compactFixture();
  try {
    const compactId = randomUUID();
    // 只读首帧后断开，后台压缩继续等待；随后所有恢复均为 GET。
    for await (const event of c.compact(sessionId, compactId)) { assert.equal(event.body.type, "snapshot"); break; }
    const first = { requestId: randomUUID(), priority: "followUp" as const, message: "压缩后的第一条问题" };
    const second = { requestId: randomUUID(), priority: "followUp" as const, message: "第二条独立补充" };
    const cancelled = { ...second, requestId: randomUUID(), message: "不应发送" };
    const saved = await c.submitInput(sessionId, first);
    assert.equal(saved.operationRequestId, compactId); assert.equal(saved.runId, undefined);
    assert.deepEqual(await c.submitInput(sessionId, first), saved);
    await c.submitInput(sessionId, second); await c.submitInput(sessionId, cancelled);
    await c.changeInput(sessionId, cancelled.requestId, "cancel");
    await c.changeInput(sessionId, first.requestId, "promote");
    const calls = f.server.requests.length; gate.resolve();
    const events = await collect(c.events(sessionId, compactId));
    const ends = events.filter(event => event.body.type === "done");
    assert.equal(ends.length, 2);
    assert.ok(ends[0]?.body.type === "done" && ends[0].body.data.nextRequestId === first.requestId);
    assert.ok(ends[1]?.body.type === "done" && ends[1].body.data.status === "completed");
    assert.equal(f.server.requests.length - calls, 3); // 一次压缩和两条独立消息。
    const messages = (await c.messages(sessionId)).filter(message => message.role === "user");
    for (const input of [first, second]) assert.equal(messages.filter(message => message.blocks.some(block => block.text === input.message)).length, 1);
    assert.equal(messages.some(message => message.blocks.some(block => block.text === cancelled.message)), false);
    const queued = await c.inputs(sessionId);
    assert.equal(queued.find(input => input.requestId === first.requestId)?.status, "delivered");
    assert.equal(queued.find(input => input.requestId === second.requestId)?.status, "delivered");
    assert.ok(queued.find(input => input.requestId === second.requestId)?.runId);
    assert.equal(queued.find(input => input.requestId === cancelled.requestId)?.status, "cancelled");
    const after = f.server.requests.length;
    await collect(c.compact(sessionId, compactId)); assert.equal(f.server.requests.length, after);
    const restored = await collect(c.events(sessionId));
    assert.ok(restored[0]?.body.type === "snapshot" && restored[0].body.data.operation?.requestId === first.requestId);
  } finally { gate.resolve(); await f.close(); }
});

test("压缩失败保留待发消息，刷新保留压缩错误且不改旧研究状态", async () => {
  const { f, c, sessionId, gate } = await compactFixture();
  try {
    const original = f.research.open.bind(f.research);
    f.research.open = async (...args) => { const h = await original(...args); h.session.compact = async () => { await gate.promise; throw new Error("mock compaction failure test-key-a"); }; return h; };
    const compactId = randomUUID(); for await (const _event of c.compact(sessionId, compactId)) break;
    await c.submitInput(sessionId, { requestId: randomUUID(), priority: "steer", message: "失败后等待确认" });
    const count = f.server.requests.length; gate.resolve();
    const events = await collect(c.events(sessionId, compactId)); const done = events.at(-1)?.body;
    assert.ok(done?.type === "done" && done.data.status === "failed" && done.data.error && !done.data.nextRequestId);
    assert.match(done.data.error.message, /mock compaction failure/); assert.doesNotMatch(done.data.error.message, /test-key-a/);
    assert.equal(f.server.requests.length, count); assert.equal((await c.inputs(sessionId))[0]?.status, "interrupted");
    const refreshed = await collect(c.events(sessionId));
    assert.ok(refreshed[0]?.body.type === "snapshot" && refreshed[0].body.data.operation?.kind === "compact");
    const terminal = refreshed.at(-1)?.body;
    assert.ok(terminal?.type === "done" && terminal.data.error && terminal.data.status === "failed" && terminal.data.run?.status === "completed");
  } finally { gate.resolve(); await f.close(); }
});

test("压缩交接保存失败时不启动研究，消息保留待确认", async () => {
  const { f, c, sessionId, gate } = await compactFixture();
  try {
    f.webStore.handoff = async () => { throw new Error("handoff write failure"); };
    const compactId = randomUUID(); for await (const _event of c.compact(sessionId, compactId)) break;
    await c.submitInput(sessionId, { requestId: randomUUID(), priority: "steer", message: "不能越过保存失败" });
    const count = f.server.requests.length; gate.resolve();
    const events = await collect(c.events(sessionId, compactId)); const done = events.at(-1)?.body;
    assert.ok(done?.type === "done" && !done.data.nextRequestId);
    assert.equal(f.server.requests.length - count, 1);
    assert.equal((await c.inputs(sessionId))[0]?.status, "interrupted");
    await collect(c.events(sessionId)); assert.equal(f.server.requests.length - count, 1);
  } finally { gate.resolve(); await f.close(); }
});

test("交接已提交但回执超时不自动执行，后续请求可清理未执行记录", async () => {
  const { f, c, sessionId, gate } = await compactFixture();
  try {
    const handoff = f.webStore.handoff.bind(f.webStore);
    f.webStore.handoff = async (previous, next) => { await handoff(previous, next); throw new Error("query timeout after commit"); };
    const compactId = randomUUID(), input = { requestId: randomUUID(), priority: "steer" as const, message: "回执不确定的待发消息" };
    for await (const _event of c.compact(sessionId, compactId)) break;
    await c.submitInput(sessionId, input);
    const count = f.server.requests.length; gate.resolve();
    await collect(c.events(sessionId, compactId));
    assert.equal(f.server.requests.length - count, 1);
    assert.equal((await c.inputs(sessionId))[0]?.status, "interrupted");
    await collect(c.chat({ sessionId, requestId: randomUUID(), message: "用户确认后的新请求" }));
    assert.equal(f.server.requests.length - count, 2);
    assert.equal((await f.webStore.request({ ownerId: ownerA, sessionId }, input.requestId))?.status, "interrupted");
    const before = f.server.requests.length;
    await collect(c.events(sessionId, compactId)); assert.equal(f.server.requests.length, before);
  } finally { gate.resolve(); await f.close(); }
});

test("在原子交接提交期间取消旧压缩请求，后继请求不会调用模型", async () => {
  const { f, c, sessionId, gate } = await compactFixture();
  const entered = deferred(), release = deferred(), aborted = deferred();
  try {
    const handoff = f.webStore.handoff.bind(f.webStore), open = f.research.open.bind(f.research);
    f.webStore.handoff = async (previous, next) => { await handoff(previous, next); entered.resolve(); await release.promise; };
    f.research.open = async (...args) => { const h = await open(...args), abort = h.abort.bind(h); h.abort = async (...options) => { aborted.resolve(); return abort(...options); }; return h; };
    const compactId = randomUUID(); for await (const _event of c.compact(sessionId, compactId)) break;
    await c.submitInput(sessionId, { requestId: randomUUID(), priority: "steer", message: "取消后不能自动研究" });
    const before = f.server.requests.length; gate.resolve(); await entered.promise;
    const cancelling = c.cancel(sessionId, compactId); await aborted.promise; release.resolve(); await cancelling;
    const events = await collect(c.events(sessionId, compactId));
    const done = events.at(-1)?.body;
    assert.ok(done?.type === "done" && done.data.status === "cancelled");
    assert.equal(f.server.requests.length - before, 1);
    assert.equal((await c.inputs(sessionId))[0]?.status, "interrupted");
  } finally { gate.resolve(); release.resolve(); await f.close(); }
});

test("重启读取已登记的压缩后请求只报告中断，不自动重放待发消息", async () => {
  const f = await webFixture();
  try {
    const c = f.client(), { sessionId } = await c.createSession({ selection: { mode: "auto" } });
    const scope = { ownerId: ownerA, sessionId }, inputId = randomUUID();
    const previous = { ...scope, requestId: randomUUID(), fingerprint: "compact", kind: "compact" as const, status: "active" as const };
    const next = { ...scope, requestId: inputId, fingerprint: "chat", kind: "chat" as const, status: "active" as const };
    await f.webStore.claim(previous); await f.webStore.handoff({ ...previous, status: "completed" }, next);
    await f.webStore.saveInputs(scope, [{ requestId: inputId, message: "重启后等待确认", priority: "steer", operationRequestId: previous.requestId, status: "queued", createdAt: new Date().toISOString() }]);
    await f.webStore.start();
    const events = await collect(c.events(sessionId, previous.requestId)); const done = events.at(-1)?.body;
    assert.ok(done?.type === "done" && done.data.status === "interrupted");
    assert.equal(f.server.requests.length, 0); assert.equal((await c.inputs(sessionId))[0]?.status, "interrupted");
  } finally { await f.close(); }
});
