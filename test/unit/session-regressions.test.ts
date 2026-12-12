import test from "node:test";
import assert from "node:assert/strict";
import { ResearchSessionService, type ResearchSessionOptions } from "../../src/sessions/service.js";
import { MemoryFileStore } from "../../src/research/file-store.js";
import { MemorySessionStore } from "../fixtures/session-store.js";
import { modelServer, selection } from "../fixtures/model-server.js";
import { sandboxFixture } from "../fixtures/research-sandbox.js";

function setup(extra: Partial<ResearchSessionOptions> = {}) {
  const store = new MemorySessionStore(), server = modelServer();
  const service = new ResearchSessionService({ store, files: new MemoryFileStore(), network: server.network, ...extra });
  return { store, server, service };
}
const note = (title: string) => ({ name: "save_note", args: { title, content: "已核对的记录" } });
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

test("真实 Pi：原生 abort 的取消状态保留到应用运行记录", async () => {
  const app = setup(), handle = await app.service.create(selection());
  app.server.toolCalls.push(note("cancelled"));
  let settledAborted = false;
  handle.session.subscribe(event => {
    if (event.type === "tool_execution_start") void handle.session.abort();
    if (event.type === "agent_settled") settledAborted = event.aborted;
  });
  try {
    const run = await handle.prompt("保存记录");
    assert.equal(settledAborted, true);
    assert.equal(run.status, "cancelled");
    assert.equal(app.store.data(handle.scope).run?.status, "cancelled");
    assert.equal(handle.state.exportState(handle.scope).materials.length, 0);
  } finally { await handle.close(); }
});

test("真实 Pi：空闲时原生手动压缩保留请求保护和检查点，不计入已结束任务额度", async () => {
  const app = setup(), selected = selection();
  let platformChecks = 0;
  selected.beforeRequest = async () => { platformChecks++; };
  const handle = await app.service.create(selected);
  const sessionId = handle.scope.sessionId;
  try {
    await handle.prompt("history ".repeat(18_000));
    const run = await handle.prompt("newer history ".repeat(10_000));
    const compaction = await handle.session.compact();
    assert.ok(compaction.summary);
    assert.equal(platformChecks, 3);
    assert.equal(app.server.requests.length, 3);
    assert.equal(app.store.data(handle.scope).run?.used.modelRequests, run.used.modelRequests);
    await handle.close();
    const requests = app.store.data(handle.scope).audit.filter(record => record.type === "model_request");
    const manual = requests.find(record => (record.data as { purpose?: string }).purpose === "manual_compaction");
    assert.ok(manual);
    assert.equal(manual.runId, undefined);
    const reopened = await app.service.open(selected, sessionId);
    try { assert.ok(reopened.session.sessionManager.getEntries().some(entry => entry.type === "compaction")); }
    finally { await reopened.close(); }
  } finally { await handle.close(); }
});

test("真实 Pi：计算额度拒绝不占用工具额度，仍可读取材料", async () => {
  const sandbox = sandboxFixture();
  const app = setup({ research: { sandbox: { baseUrl: "http://sandbox.internal", image: "test:1" } }, researchDependencies: { sandbox: sandbox.dependencies } });
  const handle = await app.service.create(selection());
  app.server.toolCalls.push(...["first", "second", "third"].map(title => ({ name: "run_python", args: { title, code: "print(1)" } })), { name: "search_materials", args: {} });
  const errors: boolean[] = [];
  handle.session.subscribe(event => { if (event.type === "tool_execution_end") errors.push(event.isError); });
  try {
    const run = await handle.prompt("计算并读取已保存材料", { hardLimits: { calculations: 1, toolCalls: 2 } });
    assert.equal(run.status, "completed");
    assert.equal(run.used.calculations, 1);
    assert.equal(run.used.toolCalls, 2);
    assert.deepEqual(errors, [false, true, true, false]);
    assert.equal(sandbox.killed(), 1);
  } finally { await handle.close(); }
});

test("真实 Pi：相同历史只保存一次检查点，无预算的统计不逐次等待状态写入", async () => {
  const app = setup(), handle = await app.service.create(selection());
  let checkpoints = 0, runWrites = 0;
  const saveCheckpoint = app.store.checkpoint.bind(app.store), saveRun = app.store.run.bind(app.store);
  app.store.checkpoint = async (...args) => { checkpoints++; await saveCheckpoint(...args); };
  app.store.run = async (...args) => { runWrites++; await saveRun(...args); };
  try {
    const run = await handle.prompt("直接回答");
    assert.equal(run.status, "completed");
    assert.equal(checkpoints, 1);
    assert.equal(app.store.data(handle.scope).checkpoint?.workspace, undefined);
    assert.equal(app.store.data(handle.scope).checkpoint?.entries.at(-1)?.type, "message");
    app.server.toolCalls.push(note("saved"));
    await handle.prompt("保存记录");
    assert.equal(runWrites, 4); // 每次任务开始、结束各写入一次；工具不另写纯统计。
    const beforeClose = checkpoints;
    await handle.close();
    assert.equal(checkpoints, beforeClose);
  } finally { await handle.close(); }
});

test("真实 Pi：检查点包含 turn_end 后追加的消息，写入等待不阻止下一工具", { timeout: 5_000 }, async () => {
  const app = setup(), handle = await app.service.create(selection());
  const started = deferred(), release = deferred(), secondTool = deferred();
  const save = app.store.checkpoint.bind(app.store);
  let blocked = false;
  app.store.checkpoint = async (...args) => {
    if (!blocked) {
      blocked = true;
      assert.ok(JSON.stringify(args[2].entries).includes("turn-tail-marker"));
      started.resolve();
      await release.promise;
    }
    await save(...args);
  };
  let requests = 0;
  app.server.network.beforeRequest = async () => { if (++requests === 2) await started.promise; };
  let turns = 0, tools = 0;
  handle.session.subscribe(event => {
    if (event.type === "turn_end" && turns++ === 0) void handle.session.sendCustomMessage({ customType: "test", content: "turn-tail-marker", display: false }, { triggerTurn: false });
    if (event.type === "tool_execution_end" && ++tools === 2) secondTool.resolve();
  });
  app.server.toolCalls.push(note("first"), note("second"));
  const running = handle.prompt("保存两份记录");
  try {
    await Promise.race([secondTool.promise, new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error("第二次工具调用被检查点写入阻止")), 2_000);
      timer.unref();
    })]);
    assert.equal(blocked, true);
    assert.equal(handle.state.exportState(handle.scope).materials.length, 2);
  } finally { release.resolve(); await running; await handle.close(); }
  assert.equal(app.store.data(handle.scope).checkpoint?.entries.at(-1)?.type, "message");
});

test("真实 Pi：审计保留原生工具耗时；审批仅查询当前请求", async () => {
  const app = setup({ policy: () => ({ action: "approve", reason: "额外授权" }) });
  const handle = await app.service.create(selection());
  const get = app.store.getApproval.bind(app.store);
  let polls = 0, duration: number | undefined;
  app.store.approvals = async () => { throw new Error("不应读取全部审批历史"); };
  app.store.getApproval = async (scope, id) => {
    if (++polls === 2) await handle.decideApproval(id, true);
    return get(scope, id);
  };
  handle.session.subscribe(event => { if (event.type === "tool_execution_end") duration = event.durationMs; });
  app.server.toolCalls.push(note("approved"));
  try { assert.equal((await handle.prompt("保存记录")).status, "completed"); }
  finally { await handle.close(); }
  assert.ok(polls >= 2);
  const end = app.store.data(handle.scope).audit.find(record => record.type === "tool_execution_end");
  assert.ok(end);
  assert.equal((end.data as { durationMs: number }).durationMs, duration);
  assert.equal(handle.state.exportState(handle.scope).materials.length, 1);
});

test("真实 Pi：授权内部异常拒绝操作，异步审计保留脱敏诊断", async () => {
  const app = setup({ policy: () => { throw new TypeError("policy failure test-key-a"); } });
  const handle = await app.service.create(selection());
  app.server.toolCalls.push(note("blocked"));
  try {
    assert.equal((await handle.prompt("保存记录")).status, "completed");
    assert.equal(handle.state.exportState(handle.scope).materials.length, 0);
  } finally { await handle.close(); }
  const record = app.store.data(handle.scope).audit.find(item => item.type === "authorization_error");
  assert.ok(record);
  assert.equal((record.data as { name: string }).name, "TypeError");
  assert.match(JSON.stringify(record.data), /policy failure/);
  assert.doesNotMatch(JSON.stringify(record.data), /test-key-a/);
  assert.doesNotMatch(JSON.stringify(app.server.requests.at(-1)?.body), /policy failure/);
});
