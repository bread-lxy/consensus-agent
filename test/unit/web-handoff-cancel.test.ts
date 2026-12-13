import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { WebEvent } from "@consensus/web-client";
import { webFixture } from "../fixtures/web.js";
import { ownerA } from "../fixtures/model-server.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(yes => { resolve = yes; });
  return { promise, resolve };
}
async function collect(events: AsyncIterable<WebEvent>) {
  const result: WebEvent[] = [];
  for await (const event of events) result.push(event);
  return result;
}

test("交接取消的终态尚未保存时，原连接继续读取后继取消事件且不额外调用模型", { timeout: 20_000 }, async () => {
  const f = await webFixture(), c = f.client();
  const compactGate = deferred(), handoffEntered = deferred(), handoffRelease = deferred();
  const cancelEntered = deferred(), finalEntered = deferred(), finalRelease = deferred(), childObserved = deferred();
  let cancelling: Promise<unknown> | undefined;
  try {
    const { sessionId } = await c.createSession({ selection: { mode: "auto" } });
    await collect(c.chat({ sessionId, requestId: randomUUID(), message: "history ".repeat(14000) }));
    await collect(c.chat({ sessionId, requestId: randomUUID(), message: "recent ".repeat(17000) }));
    const open = f.research.open.bind(f.research), handoff = f.webStore.handoff.bind(f.webStore), update = f.webStore.update.bind(f.webStore);
    f.research.open = async (...args) => {
      const handle = await open(...args), compact = handle.session.compact.bind(handle.session), abort = handle.abort.bind(handle);
      handle.session.compact = async (...options) => { await compactGate.promise; return compact(...options); };
      handle.abort = async (...options) => { cancelEntered.resolve(); return abort(...options); };
      return handle;
    };
    f.webStore.handoff = async (...args) => {
      await handoff(...args); handoffEntered.resolve(); await handoffRelease.promise;
    };
    const compactId = randomUUID(), inputId = randomUUID();
    f.webStore.update = async request => {
      if (request.requestId === inputId && request.status === "cancelled") {
        finalEntered.resolve(); await finalRelease.promise;
      }
      return update(request);
    };
    for await (const _event of c.compact(sessionId, compactId)) break;
    await c.submitInput(sessionId, { requestId: inputId, message: "取消后不可自动发送的消息", priority: "steer" });
    const callsBeforeCompaction = f.server.requests.length;
    // 保持 C 的连接读取。I 的终态保存暂停时，客户端已经通过 nextRequestId 读取 I。
    const reading = (async () => {
      const events: WebEvent[] = [];
      try {
        for await (const event of c.events(sessionId, compactId)) {
          events.push(event);
          if (event.requestId === inputId && event.body.type === "snapshot") childObserved.resolve();
        }
        return { events, error: undefined };
      } catch (error) { return { events, error }; }
    })();
    compactGate.resolve(); await handoffEntered.promise;
    cancelling = c.cancel(sessionId, compactId);
    await cancelEntered.promise; handoffRelease.resolve(); await finalEntered.promise;
    const beforeSaved = await Promise.race([
      childObserved.promise.then(() => "child-stream"),
      reading.then(() => "read-ended-before-child"),
    ]);
    assert.equal(beforeSaved, "child-stream", "保存取消终态期间，应读取 I 的事件流，不能返回 HTTP 409 并中断接续");
    finalRelease.resolve();
    const result = await reading; await cancelling;
    assert.equal(result.error, undefined);
    const done = result.events.filter(event => event.body.type === "done");
    assert.equal(done.length, 2);
    assert.ok(done[0]?.body.type === "done" && done[0].requestId === compactId && done[0].body.data.nextRequestId === inputId);
    assert.ok(done[1]?.body.type === "done" && done[1].requestId === inputId && done[1].body.data.status === "cancelled");
    assert.equal(f.server.requests.length - callsBeforeCompaction, 1, "仅执行原来的压缩请求，取消后继不产生模型调用");
    assert.equal((await c.inputs(sessionId)).find(input => input.requestId === inputId)?.status, "interrupted");
    assert.equal((await f.webStore.request({ ownerId: ownerA, sessionId }, inputId))?.status, "cancelled");
  } finally {
    compactGate.resolve(); handoffRelease.resolve(); finalRelease.resolve();
    await cancelling?.catch(() => {});
    await f.close();
  }
});
