import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { MemoryWebStore } from "../fixtures/web.js";
import type { WebRequest } from "../../src/web/store.js";
import { ownerA, ownerB } from "../fixtures/model-server.js";
const request = (sessionId: string = randomUUID()): WebRequest => ({ ownerId: ownerA, sessionId, requestId: randomUUID(), fingerprint: "first", kind: "chat", status: "active" });

test("请求测试存储：原子交接、终态重试、创建顺序与恢复后不重新执行", async () => {
  const store = new MemoryWebStore(), first = request(), next: WebRequest = { ...request(first.sessionId), fingerprint: "next" };
  await store.claim(first); const ended: WebRequest = { ...first, status: "completed", notices: { "compaction_error:threshold": "压缩失败" } };
  await store.handoff(ended, next); await store.handoff(ended, next);
  assert.equal((await store.request(first, first.requestId))?.nextRequestId, next.requestId);
  assert.deepEqual((await store.request(first, first.requestId))?.notices, ended.notices);
  await store.update(ended);
  assert.equal((await store.latestRequest(first))?.requestId, next.requestId);
  await assert.rejects(store.update(first), { code: "REQUEST_CONFLICT" });
  await assert.rejects(store.update({ ...ended, notices: {} }), { code: "REQUEST_CONFLICT" });
  await store.start(); await store.handoff(ended, next);
  assert.equal((await store.request(next, next.requestId))?.status, "interrupted");
  assert.equal((await store.claim(next)).created, false);
});

test("请求测试存储：冲突不留下半次交接，修复隔离账户与会话", async () => {
  const store = new MemoryWebStore(), first = request(), collision = { ...request(first.sessionId), fingerprint: "old" };
  await store.claim(collision); await store.update({ ...collision, status: "completed" }); await store.claim(first);
  await assert.rejects(store.handoff({ ...first, status: "completed" }, collision), { code: "REQUEST_CONFLICT" });
  assert.equal((await store.request(first, first.requestId))?.status, "active");
  assert.equal((await store.request(first, first.requestId))?.nextRequestId, undefined);
  const other = { ...request(first.sessionId), ownerId: ownerB }; await store.claim(other);
  await store.interruptOrphans(first);
  assert.equal((await store.request(first, first.requestId))?.status, "interrupted");
  assert.equal((await store.request(other, other.requestId))?.status, "active");
  assert.equal(await store.latestRequest({ ...first, sessionId: randomUUID() }), undefined);
});
