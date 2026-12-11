import test from "node:test";
import assert from "node:assert/strict";
import { ResearchSessionService, type ResearchSessionOptions } from "../../src/sessions/service.js";
import { MemoryFileStore } from "../../src/research/file-store.js";
import { ResearchWorkspace } from "../../src/research/workspace.js";
import { AuditWriter } from "../../src/sessions/audit.js";
import { MemorySessionStore } from "../fixtures/session-store.js";
import { modelServer, selection, ownerB } from "../fixtures/model-server.js";
import { sandboxFixture } from "../fixtures/research-sandbox.js";
import type { AuditRecord, RunState } from "../../src/sessions/types.js";
import { cleanupAbandonedSandboxes } from "../../src/sessions/maintenance.js";

function setup(extra: Partial<ResearchSessionOptions> = {}) {
  const store = new MemorySessionStore(), files = new MemoryFileStore(), server = modelServer();
  const service = new ResearchSessionService({ store, files, network: server.network, ...extra });
  return { store, files, server, service };
}
const note = (title: string) => ({ name: "save_note", args: { title, content: "已核对的记录" } });

test("真实 Pi：拦截回传模型，后续授权内工具正常执行，不修改工具参数", async () => {
  const app = setup({ policy: request => request.input.title === "blocked" ? { action: "deny", reason: "这项操作未授权" } : { action: "allow" } });
  const handle = await app.service.create(selection());
  app.server.toolCalls.push(note("blocked"), note("allowed"));
  try {
    const run = await handle.prompt("保存记录");
    assert.equal(run.status, "completed");
    const snapshot = handle.state.exportState(handle.scope);
    assert.deepEqual(snapshot.materials.map(item => item.title), ["allowed"]);
    assert.ok(app.server.requests.some(request => JSON.stringify(request.body).includes("这项操作未授权")));
    assert.equal((await app.store.operations(handle.scope)).length, 1);
  } finally { await handle.close(); }
});

test("真实 Pi：新增授权只执行一次；额度审批不能超过服务端上限", async () => {
  const app = setup();
  const handle = await app.service.create(selection());
  const decisions: Promise<unknown>[] = []; let requested = 0;
  handle.subscribe(event => {
    if (event.type === "approval" && event.approval.status === "pending") {
      requested++;
      decisions.push((async () => {
        await assert.rejects(handle.decideApproval(event.approval.id, true, 99), { code: "APPROVAL_LIMIT_INVALID" });
        await handle.decideApproval(event.approval.id, true, 3);
        await assert.rejects(handle.decideApproval(event.approval.id, true, 3), { code: "APPROVAL_NOT_PENDING" });
      })());
    }
  });
  app.server.toolBatches.push([note("a"), note("b"), note("c")]);
  try {
    const run = await handle.prompt("保存记录", { limits: { toolCalls: 1 }, hardLimits: { toolCalls: 3 } });
    await Promise.all(decisions);
    assert.equal(run.status, "completed"); assert.equal(requested, 1); assert.equal(run.used.toolCalls, 3);
    assert.equal(handle.state.exportState(handle.scope).materials.length, 3);
  } finally { await handle.close(); }
});

test("真实 Pi：审批取消与超时不会执行工具，也不会一直等待", async () => {
  for (const cancel of [true, false]) {
    const app = setup({ policy: () => ({ action: "approve", reason: "需要新增授权" }), approvalTimeoutMs: 30 });
    const handle = await app.service.create(selection());
    app.server.toolCalls.push(note("waiting"));
    if (cancel) handle.subscribe(event => { if (event.type === "approval" && event.approval.status === "pending") void handle.abort(); });
    try {
      const run = await handle.prompt("等待授权");
      assert.equal(run.status, cancel ? "cancelled" : "completed");
      assert.equal(handle.state.exportState(handle.scope).materials.length, 0);
      const approvals = await app.store.approvals(handle.scope);
      assert.equal(approvals[0]?.status, cancel ? "cancelled" : "expired");
    } finally { await handle.close(); }
  }
});

test("真实 Pi：审计持续失败不阻止工具；订阅者抛出异常也不影响任务", async () => {
  const app = setup({ auditCapacity: 3, auditRetryMs: 5 });
  app.store.failAudit = true;
  const handle = await app.service.create(selection());
  handle.subscribe(() => { throw new Error("frontend disconnected"); });
  handle.subscribe(async () => { throw new Error("async frontend disconnected"); });
  app.server.toolCalls.push(note("a"), note("b"));
  try {
    const run = await handle.prompt("继续研究");
    assert.equal(run.status, "completed");
    assert.equal(handle.state.exportState(handle.scope).materials.length, 2);
    assert.ok(handle.status.notices.audit);
  } finally { app.store.failAudit = false; await handle.close(); }
  assert.ok(app.store.data(handle.scope).audit.some(record => record.type === "audit_gap"));
});

test("真实 Pi：偏好按用户隔离、更新并且不写入历史；恢复保留最终消息", async () => {
  const app = setup();
  await app.service.setPreferences(selection().connection.ownerId, { language: "pref-marker-a" });
  const first = await app.service.create(selection());
  const other = selection(); other.connection.ownerId = ownerB;
  const second = await app.service.create(other);
  try {
    await first.prompt("first request"); await second.prompt("second request");
    assert.ok(JSON.stringify(app.server.requests[0]!.body).includes("pref-marker-a"));
    assert.ok(!JSON.stringify(app.server.requests[1]!.body).includes("pref-marker-a"));
    await app.service.setPreferences(first.scope.ownerId, { language: "pref-marker-new" });
    app.server.toolCalls.push(note("persisted"));
    await first.prompt("third request");
    const payload = JSON.stringify(app.server.requests.at(-1)!.body);
    assert.equal(payload.split("pref-marker-new").length - 1, 1);
    assert.ok(!payload.includes("pref-marker-a"));
    assert.ok(!JSON.stringify(first.session.messages).includes("pref-marker-new"));
    const sessionId = first.scope.sessionId;
    await first.close();
    const reopened = await app.service.open(selection(), sessionId);
    assert.equal(reopened.session.messages.at(-1)?.role, "assistant");
    assert.equal(reopened.state.exportState(reopened.scope).materials[0]?.title, "persisted");
    await assert.rejects(app.service.open(other, sessionId), { code: "SESSION_NOT_FOUND" });
    await reopened.close();
  } finally { await first.close(); await second.close(); }
});

test("真实 Pi：中断恢复保留已保存文件，未知计算请求确认，预算不因恢复而归零", async () => {
  const sandbox = sandboxFixture();
  const app = setup({ research: { sandbox: { baseUrl: "http://sandbox.internal", image: "test:1" } }, researchDependencies: { sandbox: sandbox.dependencies } });
  const original = await app.service.create(selection()), scope = original.scope;
  const workspace = original.state.workspace(scope);
  const calculation = workspace.beginCalculation("unknown-call", "old", "print(1)", [], ["a.csv", "b.csv"]);
  const artifact = await workspace.addArtifact(calculation.id, "a.csv", Buffer.from("a\n1"));
  calculation.calculation!.files[0] = { name: "a.csv", status: "saved", material_id: artifact.id };
  await workspace.persist();
  const run: RunState = { id: "interrupted-run", prompt: "计算后继续研究", startedAt: new Date().toISOString(), status: "running", limits: {}, hardLimits: {}, used: { modelRequests: 3, toolCalls: 1, calculations: 1 } };
  app.store.data(scope).run = run;
  app.store.data(scope).operations.set("old-op", { id: "old-op", runId: run.id, toolCallId: "unknown-call", toolName: "run_python", input: { code: "print(1)" }, status: "started", startedAt: run.startedAt });
  await original.close();
  const restored = await app.service.open(selection(), scope.sessionId);
  let confirmations = 0; const decisions: Promise<unknown>[] = [];
  restored.subscribe(event => { if (event.type === "approval" && event.approval.status === "pending") { confirmations++; decisions.push(restored.decideApproval(event.approval.id, true)); } });
  app.server.toolCalls.push({ name: "run_python", args: { title: "new", code: "print(2)" } });
  try {
    assert.equal(restored.state.workspace(scope).get("m1").calculation?.execution, "unknown");
    assert.equal(Buffer.from(await restored.state.workspace(scope).readFile(restored.state.workspace(scope).get("m2"))).toString(), "a\n1");
    const resumed = await restored.resume(); await Promise.all(decisions);
    assert.equal(confirmations, 1); assert.equal(resumed.status, "completed");
    assert.ok(resumed.used.modelRequests > 3); assert.equal(resumed.used.calculations, 2);
    assert.equal(sandbox.killed(), 1);
    await restored.close();
    const reopened = await app.service.open(selection(), scope.sessionId);
    reopened.subscribe(event => { if (event.type === "approval" && event.approval.status === "pending") confirmations++; });
    app.server.toolCalls.push({ name: "run_python", args: { title: "next", code: "print(3)" } });
    try { assert.equal((await reopened.prompt("继续计算")).status, "completed"); assert.equal(confirmations, 1); }
    finally { await reopened.close(); }
  } finally { await restored.close(); }
});

test("审计队列故障恢复后补写，并清除敏感参数", async () => {
  let fail = true; const written: AuditRecord[] = [];
  const writer = new AuditWriter(async records => { if (fail) throw new Error("unavailable"); written.push(...records); }, () => {}, { capacity: 2, retryMs: 1, secrets: ["key-value"] });
  writer.enqueue("tool", { authorization: "secret", code: "private code", query: "key-value", url: "https://example.com/?token=secret" });
  await new Promise(resolve => setTimeout(resolve, 10));
  writer.enqueue("tool", { index: 2 }); writer.enqueue("tool", { index: 3 });
  fail = false;
  assert.equal(await writer.close(500), true);
  assert.ok(written.some(record => record.type === "audit_gap"));
  assert.doesNotMatch(JSON.stringify(written), /key-value|private code|token=secret/);
});

test("真实 Pi：额度已经批准但运行状态尚未保存时，恢复沿用原授权", async () => {
  const app = setup(), original = await app.service.create(selection()), scope = original.scope;
  const run: RunState = { id: "approved-run", prompt: "保存记录", startedAt: new Date().toISOString(), status: "running",
    limits: { toolCalls: 1 }, hardLimits: { toolCalls: 2 }, used: { modelRequests: 1, toolCalls: 1, calculations: 0 } };
  app.store.data(scope).run = run;
  app.store.data(scope).approvals.set("approved-budget", { id: "approved-budget", runId: run.id, kind: "budget", subject: "工具额度",
    binding: `${run.id}:toolCalls:1`, status: "approved", counter: "toolCalls", requestedLimit: 2, maximum: 2, grantedLimit: 2,
    createdAt: run.startedAt, expiresAt: new Date(Date.now() - 1000).toISOString() });
  await original.close();
  const restored = await app.service.open(selection(), scope.sessionId);
  let requests = 0;
  restored.subscribe(event => { if (event.type === "approval" && event.approval.status === "pending") requests++; });
  app.server.toolCalls.push(note("approved"));
  try {
    const result = await restored.resume();
    assert.equal(result.status, "completed"); assert.equal(result.used.toolCalls, 2); assert.equal(requests, 0);
  } finally { await restored.close(); }
});

test("恢复快照保留真实执行状态，导出不修改正在执行的计算", () => {
  const workspace = new ResearchWorkspace();
  const material = workspace.beginCalculation("call", "test", "print(1)", [], []);
  const recovering = workspace.exportRecoveryState();
  assert.equal(recovering.materials[0]?.calculation?.execution, "unknown");
  assert.equal(material.calculation?.execution, "running");
  const other = new ResearchWorkspace(workspace.scope, workspace.files);
  other.restoreState(recovering);
  assert.equal(other.get("m1").calculation?.execution, "unknown");
});

test("后台沙箱清理跳过活动会话，失败可重试且不改变未知计算结果", async () => {
  const config = { baseUrl: "http://sandbox.internal", image: "test:1" }, app = setup();
  const handle = await app.service.create(selection()), workspace = handle.state.workspace(handle.scope);
  const record = workspace.beginCalculation("call", "pending", "print(1)", [], []).calculation!;
  record.sandboxId = "remote-id"; record.sandboxService = config.baseUrl;
  await workspace.persist();
  let removed = 0;
  assert.deepEqual(await cleanupAbandonedSandboxes(app.store, config, async () => { removed++; }), { removed: 0, failed: 0 });
  await handle.close();
  assert.deepEqual(await cleanupAbandonedSandboxes(app.store, config, async () => { throw new Error("remote unavailable"); }), { removed: 0, failed: 1 });
  assert.deepEqual(await cleanupAbandonedSandboxes(app.store, config, async () => { removed++; }), { removed: 1, failed: 0 });
  assert.equal(removed, 1);
  const recovered = (await app.store.load(handle.scope))!.workspace!.materials[0]!.calculation!;
  assert.equal(recovered.cleanup, "delete_accepted"); assert.equal(recovered.execution, "unknown");
});

test("Render 后台清理调用认证删除接口，保留未知计算和其他服务记录", async () => {
  const { createServer } = await import("node:http");
  const calls: { method?: string; url?: string; authorization?: string }[] = [];
  const server = createServer((request, response) => {
    calls.push({ method: request.method, url: request.url, authorization: request.headers.authorization });
    response.writeHead(204).end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const config = { provider: "render" as const, baseUrl: `http://127.0.0.1:${address.port}`, apiKey: "test-only-".repeat(4) };
  const app = setup();
  try {
    const handle = await app.service.create(selection()), workspace = handle.state.workspace(handle.scope);
    const record = workspace.beginCalculation("render-call", "pending", "pass", [], []).calculation!;
    record.sandboxId = "known-id"; record.sandboxService = config.baseUrl;
    const other = workspace.beginCalculation("other-call", "other", "pass", [], []).calculation!;
    other.sandboxId = "other-id"; other.sandboxService = "https://other.example";
    await workspace.persist(); await handle.close();
    assert.deepEqual(await cleanupAbandonedSandboxes(app.store, config), { removed: 1, failed: 0 });
    assert.deepEqual(calls, [{ method: "DELETE", url: "/v1/jobs/known-id", authorization: `Bearer ${config.apiKey}` }]);
    const materials = (await app.store.load(handle.scope))!.workspace!.materials;
    assert.equal(materials[0]!.calculation!.execution, "unknown");
    assert.equal(materials[0]!.calculation!.cleanup, "delete_accepted");
    assert.equal(materials[1]!.calculation!.cleanup, "unconfirmed");
  } finally {
    await app.service.close();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test("审计慢写入在后台启动，关闭有等待时限并保留不完整标记", async () => {
  let release!: () => void, started = false; const notices: string[] = [];
  const writer = new AuditWriter(async () => { started = true; await new Promise<void>(resolve => { release = resolve; }); }, message => { if (message) notices.push(message); });
  writer.enqueue("test", {}); assert.equal(started, false);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(await writer.close(20), false);
  assert.ok(notices.some(message => message.includes("不完整")));
  release();
});
