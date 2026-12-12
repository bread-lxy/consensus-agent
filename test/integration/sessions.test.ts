import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";
import { PostgresSessionStore } from "../../src/sessions/postgres.js";
import { ResearchSessionService } from "../../src/sessions/service.js";
import { MemoryFileStore } from "../../src/research/file-store.js";
import { defaultResearchLimits } from "../../src/research/limits.js";
import { ResearchWorkspace } from "../../src/research/workspace.js";
import { modelServer, selection } from "../fixtures/model-server.js";
import { SessionError, type Approval } from "../../src/sessions/types.js";

const connectionString = process.env.TEST_DATABASE_URL;
if (!connectionString || !new URL(connectionString).pathname.endsWith("_test")) throw new Error("请配置独立的 TEST_DATABASE_URL，数据库名必须以 _test 结尾。");
const schema = "pi_session_test_" + randomUUID().replaceAll("-", "");
const admin = new Pool({ connectionString });
const pool = new Pool({ connectionString, options: "-c search_path=" + schema, max: 8, statement_timeout: 5000, query_timeout: 10_000 });
const store = new PostgresSessionStore(pool);
before(async () => {
  await admin.query("CREATE SCHEMA " + schema);
  const sql = await readFile(new URL("../../migrations/002_research_sessions.sql", import.meta.url), "utf8");
  await pool.query(sql); await pool.query(sql);
});
after(async () => { await pool.end(); await admin.query("DROP SCHEMA " + schema + " CASCADE"); await admin.end(); });
async function create() {
  const scope = { ownerId: randomUUID(), sessionId: randomUUID() };
  await store.create({ scope, limits: defaultResearchLimits, researchContext: {} }); return scope;
}
async function openAfterCrash(service: ResearchSessionService, sessionId: string) {
  // 子进程退出与 PostgreSQL 检测连接关闭是两个事件，等待数据库释放会话占用。
  const deadline = Date.now() + 5000;
  for (;;) {
    try { return await service.open(selection(), sessionId); }
    catch (error) {
      if (!(error instanceof SessionError) || error.code !== "SESSION_BUSY" || Date.now() >= deadline) throw error;
      await delay(25);
    }
  }
}

test("真实 PostgreSQL：会话执行互斥、用户隔离及旧执行者写入拒绝", async () => {
  const scope = await create(), first = await store.acquire(scope);
  await assert.rejects(store.acquire(scope), { code: "SESSION_BUSY" });
  assert.equal(await store.load({ ...scope, ownerId: "other" }), undefined);
  await assert.rejects(store.acquire({ ...scope, ownerId: "other" }), { code: "SESSION_NOT_FOUND" });
  await first.release();
  const second = await store.acquire(scope);
  try {
    const snapshot = new ResearchWorkspace(scope).exportState();
    await assert.rejects(store.workspace(scope, first.token, snapshot), { code: "SESSION_LEASE_LOST" });
    await store.workspace(scope, second.token, snapshot);
    assert.deepEqual((await store.load(scope))?.workspace, snapshot);
  } finally { await second.release(); }
});

test("真实 PostgreSQL：审批并发决定仅一次生效，过期不能批准", async () => {
  const scope = await create(), lease = await store.acquire(scope);
  try {
    const approval: Approval = { id: randomUUID(), runId: "run", kind: "budget", subject: "quota", binding: "call", status: "pending", createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(), counter: "toolCalls", requestedLimit: 2, maximum: 3 };
    await store.approval(scope, lease.token, approval);
    assert.deepEqual(await store.getApproval(scope, approval.id), approval);
    assert.equal(await store.getApproval({ ...scope, ownerId: "other" }, approval.id), undefined);
    assert.equal(await store.getApproval({ ...scope, sessionId: randomUUID() }, approval.id), undefined);
    await assert.rejects(store.decide(scope, approval.id, "approved", 4), { code: "APPROVAL_LIMIT_INVALID" });
    const choices = await Promise.all([store.decide(scope, approval.id, "approved", 3), store.decide(scope, approval.id, "rejected")]);
    assert.equal(choices.filter(Boolean).length, 1);
    const expired = { ...approval, id: randomUUID(), expiresAt: new Date(Date.now() - 1000).toISOString() };
    await store.approval(scope, lease.token, expired);
    assert.equal((await store.decide(scope, expired.id, "approved", 3))?.status, "expired");
  } finally { await lease.release(); }
});

test("真实 PostgreSQL 与 Pi：关闭后恢复历史、材料与偏好，审计重试不会重复插入", async () => {
  const server = modelServer(), service = new ResearchSessionService({ store, files: new MemoryFileStore(), network: server.network });
  const handle = await service.create(selection(), { purpose: "用户提供的用途" });
  await service.setPreferences(handle.scope.ownerId, { language: "中文" });
  server.toolCalls.push({ name: "save_note", args: { title: "数据库记录", content: "可恢复正文" } });
  const result = await handle.prompt("保存研究材料"); assert.equal(result.status, "completed");
  const scope = handle.scope;
  await handle.close();
  const restored = await service.open(selection(), scope.sessionId);
  try {
    assert.equal(restored.session.messages.at(-1)?.role, "assistant");
    assert.equal(restored.state.exportState(scope).materials[0]?.text, "可恢复正文");
    assert.deepEqual(await store.getPreferences(scope.ownerId), { language: "中文" });
    const entry = { id: randomUUID(), type: "test", at: new Date().toISOString(), sequence: 1, data: { okay: true } };
    await store.audit(scope, [entry]); await store.audit(scope, [entry]);
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM research_audit WHERE id=$1", [entry.id])).rows[0].count, 1);
  } finally { await restored.close(); await service.close(); }
});

test("真实 PostgreSQL：清理仅扫描确有未释放沙箱的会话", async () => {
  const scope = await create(), lease = await store.acquire(scope), workspace = new ResearchWorkspace(scope);
  try {
    workspace.beginCalculation("test", "pending", "print(1)", [], []);
    const record = workspace.get("m1").calculation!;
    record.sandboxId = "sandbox-test"; record.sandboxService = "http://sandbox.internal";
    await store.workspace(scope, lease.token, workspace.exportRecoveryState());
    assert.ok((await store.abandoned(100)).some(found => found.sessionId === scope.sessionId));
  } finally { await lease.release(); }
});

for (const checkpointCommitted of [true, false]) test(`真实进程中断：检查点${checkpointCommitted ? "已保存" : "尚未保存"}时恢复材料与未知计算，不重放已完成笔记`, { timeout: 40_000 }, async () => {
  const child = fork(fileURLToPath(new URL("../fixtures/crash-session.ts", import.meta.url)), [schema, checkpointCommitted ? "committed" : "pending"], {
    execArgv: ["--import", "tsx"], env: { ...process.env, TEST_DATABASE_URL: connectionString }, silent: true,
  });
  try {
    const scope = await new Promise<{ ownerId: string; sessionId: string }>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Child did not enter calculation")), 30_000);
      child.once("error", reject);
      child.once("exit", () => { clearTimeout(timeout); reject(new Error("Child exited before calculation")); });
      child.on("message", message => {
        const value = message as { type: string; scope: { ownerId: string; sessionId: string } };
        clearTimeout(timeout);
        if (value.type === "running") resolve(value.scope); else reject(new Error("Child initialization failed"));
      });
    });
    await new Promise<void>(resolve => { child.once("exit", () => resolve()); child.kill(); });
    const server = modelServer(), service = new ResearchSessionService({ store, files: new MemoryFileStore(), network: server.network });
    const restored = await openAfterCrash(service, scope.sessionId);
    try {
      const snapshot = restored.state.exportState(scope);
      assert.equal(snapshot.materials[0]?.text, "进程退出后仍应保留");
      assert.equal(snapshot.materials[1]?.calculation?.execution, "unknown");
      assert.equal(restored.status.run?.status, "interrupted");
      assert.equal(restored.session.messages.some(message => message.role === "toolResult" && message.toolName === "save_note"), checkpointCommitted);
      assert.ok(!restored.session.messages.some(message => message.role === "toolResult" && message.toolName === "run_python"));
      assert.equal((await store.operations(scope)).filter(operation => operation.status === "succeeded").length, 1);
      assert.equal((await restored.resume()).status, "completed");
      assert.equal(restored.state.exportState(scope).materials.filter(material => material.title === "已完成工作").length, 1);
      assert.equal((await store.operations(scope)).filter(operation => operation.status === "succeeded").length, 1);
    } finally { await restored.close(); }
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill(); }
});
