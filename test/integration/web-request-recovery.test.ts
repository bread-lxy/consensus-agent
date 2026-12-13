import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { PostgresWebStore, type WebRequest } from "../../src/web/store.js";
import { PostgresSessionStore } from "../../src/sessions/postgres.js";
import { defaultResearchLimits } from "../../src/research/limits.js";
import { migrateWeb } from "../../src/web/migrations.js";
import { ownerA, ownerB } from "../fixtures/model-server.js";

const connectionString = process.env.TEST_DATABASE_URL;
if (!connectionString || !new URL(connectionString).pathname.endsWith("_test")) throw new Error("请求恢复数据库测试必须使用独立的 TEST_DATABASE_URL，名称以 _test 结尾。");
const schema = "pi_request_test_" + randomUUID().replaceAll("-", "");
const admin = new Pool({ connectionString }), pool = new Pool({ connectionString, options: "-c search_path=" + schema, max: 6, query_timeout: 10000 });
const sessions = new PostgresSessionStore(pool);
before(async () => { await admin.query("CREATE SCHEMA " + schema); await migrateWeb(pool); await migrateWeb(pool); });
after(async () => { await pool.end(); await admin.query("DROP SCHEMA " + schema + " CASCADE"); await admin.end(); });
async function scopeFor(store: PostgresWebStore, ownerId = ownerA, sessionId = randomUUID()) {
  const scope = { ownerId, sessionId };
  await sessions.create({ scope, limits: defaultResearchLimits, researchContext: {} });
  await store.bind(scope, { source: "personal", connectionId: randomUUID(), providerId: "test", modelId: "mock", identity: "hash" });
  return scope;
}
const requestFor = (scope: { ownerId: string; sessionId: string }, fingerprint = "prompt"): WebRequest => ({ ...scope, requestId: randomUUID(), fingerprint, kind: "chat", status: "active" });

test("PostgreSQL：交接原子结束前驱、登记后继，重复交接不重放且保留警告", async () => {
  const store = new PostgresWebStore(pool); await store.start();
  try {
    const scope = await scopeFor(store), previous = requestFor(scope), next = requestFor(scope, "follow-up");
    await store.claim(previous);
    const ended: WebRequest = { ...previous, status: "completed", notices: { "compaction_error:threshold": "压缩未完成" } };
    await Promise.all([store.handoff(ended, next), store.handoff(ended, next)]);
    assert.equal((await store.request(scope, previous.requestId))?.status, "completed");
    assert.equal((await store.request(scope, previous.requestId))?.nextRequestId, next.requestId);
    assert.deepEqual((await store.request(scope, previous.requestId))?.notices, ended.notices);
    assert.equal((await store.request(scope, next.requestId))?.status, "active");
    assert.equal((await store.latestRequest(scope))?.requestId, next.requestId);
    assert.equal((await store.claim(next)).created, false);
    await assert.rejects(store.handoff(ended, { ...next, fingerprint: "other-content" }), { code: "REQUEST_CONFLICT" });
    await store.update({ ...next, status: "completed" });
    await store.handoff(ended, next);
    await store.update(ended); // 不带 nextRequestId 的终局重试也不能清除交接关系。
    assert.equal((await store.request(scope, previous.requestId))?.nextRequestId, next.requestId);
    assert.equal((await store.request(scope, next.requestId))?.status, "completed");
    assert.equal((await store.latestRequest(scope))?.requestId, next.requestId);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM web_requests WHERE owner_id=$1 AND session_id=$2", [scope.ownerId, scope.sessionId])).rows[0].n, 2);
  } finally { await store.close(); }
});

test("PostgreSQL：后继冲突时交接整条回滚，错误指纹与跨账户请求不能改写记录", async () => {
  const store = new PostgresWebStore(pool); await store.start();
  try {
    const scope = await scopeFor(store), existing = requestFor(scope, "already-exists"), previous = requestFor(scope);
    await store.claim(existing); await store.update({ ...existing, status: "completed" }); await store.claim(previous);
    const ended: WebRequest = { ...previous, status: "completed" };
    await assert.rejects(store.handoff(ended, { ...existing, fingerprint: "different" }), { code: "REQUEST_CONFLICT" });
    assert.equal((await store.request(scope, previous.requestId))?.status, "active");
    assert.equal((await store.request(scope, previous.requestId))?.nextRequestId, undefined);
    const next = requestFor(scope, "next");
    await assert.rejects(store.handoff({ ...ended, fingerprint: "wrong" }, next), { code: "REQUEST_CONFLICT" });
    await assert.rejects(store.handoff(ended, { ...next, ownerId: ownerB }), { code: "REQUEST_CONFLICT" });
    await assert.rejects(store.handoff({ ...ended, ownerId: ownerB }, { ...next, ownerId: ownerB }), { code: "REQUEST_CONFLICT" });
    assert.equal(await store.request(scope, next.requestId), undefined);
    assert.equal((await store.request(scope, previous.requestId))?.status, "active");
  } finally { await store.close(); }
});

test("PostgreSQL：终态不可回写 active，幂等比较包含 run/error/notices，已有交接不可覆盖", async () => {
  const store = new PostgresWebStore(pool); await store.start();
  try {
    const scope = await scopeFor(store), active = requestFor(scope);
    await store.claim(active);
    const completed: WebRequest = { ...active, status: "completed", notices: { "compaction_error:overflow": "上下文压缩失败" } };
    await store.update(completed); await store.update(structuredClone(completed));
    await assert.rejects(store.update(active), { code: "REQUEST_CONFLICT" });
    await assert.rejects(store.update({ ...completed, status: "failed" }), { code: "REQUEST_CONFLICT" });
    await assert.rejects(store.update({ ...completed, notices: {} }), { code: "REQUEST_CONFLICT" });
    await assert.rejects(store.update({ ...completed, error: { code: "NEW", message: "不同错误", requestId: active.requestId } }), { code: "REQUEST_CONFLICT" });
    await assert.rejects(store.update({ ...completed, fingerprint: "different" }), { code: "REQUEST_CONFLICT" });
    await assert.rejects(store.update({ ...completed, ownerId: ownerB }), { code: "REQUEST_CONFLICT" });
    await assert.rejects(store.update({ ...completed, nextRequestId: randomUUID() }), { code: "REQUEST_CONFLICT" });
    assert.equal((await store.request(scope, active.requestId))?.status, "completed");
    assert.deepEqual((await store.request(scope, active.requestId))?.notices, completed.notices);
    const empty = requestFor(scope, "empty-notices"); await store.claim(empty);
    await store.update({ ...empty, status: "completed" }); await store.update({ ...empty, status: "completed", notices: {} });
  } finally { await store.close(); }
});

test("PostgreSQL：遗留请求只修复指定账户会话，最新读取按创建时间与编号排序", async () => {
  const store = new PostgresWebStore(pool); await store.start();
  try {
    const scope = await scopeFor(store), other = await scopeFor(store, ownerB, scope.sessionId);
    const first = requestFor(scope), second = requestFor(other);
    await store.claim(first); await store.claim(second); await store.interruptOrphans(scope);
    assert.equal((await store.request(scope, first.requestId))?.status, "interrupted");
    assert.equal((await store.request(other, second.requestId))?.status, "active");
    const newest = requestFor(scope, "newest"); await store.claim(newest); await store.update({ ...newest, status: "completed" });
    await pool.query("UPDATE web_requests SET created_at=$4,updated_at=$5 WHERE owner_id=$1 AND session_id=$2 AND request_id=$3", [scope.ownerId, scope.sessionId, first.requestId, "2026-01-01", "2026-12-31"]);
    await pool.query("UPDATE web_requests SET created_at=$4,updated_at=$4 WHERE owner_id=$1 AND session_id=$2 AND request_id=$3", [scope.ownerId, scope.sessionId, newest.requestId, "2026-02-01"]);
    assert.equal((await store.latestRequest(scope))?.requestId, newest.requestId);
    await pool.query("UPDATE web_requests SET created_at=$3 WHERE owner_id=$1 AND session_id=$2", [scope.ownerId, scope.sessionId, "2026-02-01"]);
    assert.equal((await store.latestRequest(scope))?.requestId, [first.requestId, newest.requestId].sort().at(-1));
    assert.equal((await store.latestRequest(other))?.requestId, second.requestId);
    assert.equal(await store.latestRequest({ ...scope, sessionId: randomUUID() }), undefined);
  } finally { await store.close(); }
});

test("PostgreSQL：writer 释放后不能写入，重启只标记交接后继中断而不重新登记", async () => {
  const store = new PostgresWebStore(pool), restored = new PostgresWebStore(pool); await store.start();
  try {
    const scope = await scopeFor(store), previous = requestFor(scope), next = requestFor(scope, "next");
    await store.claim(previous); const ended: WebRequest = { ...previous, status: "completed" }; await store.handoff(ended, next);
    await store.close();
    await assert.rejects(store.update(ended), { code: "WEB_LEASE_LOST" });
    await assert.rejects(store.handoff(ended, next), { code: "WEB_LEASE_LOST" });
    await assert.rejects(store.interruptOrphans(scope), { code: "WEB_LEASE_LOST" });
    await restored.start();
    assert.equal((await restored.request(scope, next.requestId))?.status, "interrupted");
    assert.equal((await restored.request(scope, previous.requestId))?.status, "completed");
    assert.equal((await restored.request(scope, previous.requestId))?.nextRequestId, next.requestId);
    assert.equal((await restored.claim(next)).created, false);
    await restored.handoff(ended, next); // 原交接重试不能把已中断后继重新设为 active。
    assert.equal((await restored.request(scope, next.requestId))?.status, "interrupted");
  } finally { await store.close(); await restored.close(); }
});
