import test from "node:test";
import assert from "node:assert/strict";
import { SessionManager, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createPythonRunner } from "../../src/research/python.js";
import { ResearchWorkspace } from "../../src/research/workspace.js";
import { createRunPythonTool } from "../../src/tools/run-python.js";
import type { ResearchToolDetails } from "../../src/tools/index.js";
import { createSession } from "../../src/agent.js";
import { modelServer, selection } from "../fixtures/model-server.js";

import { sandboxFixture } from "../fixtures/research-sandbox.js";

const config = { baseUrl: "http://sandbox.internal:8080", image: "test-image:1", apiKey: "sandbox-secret" };

test("沙箱传入明确材料，限制网络与资源，保存结果文件后删除实例", async () => {
  const fixture = sandboxFixture();
  const store = new ResearchWorkspace();
  const data = await store.addFile({ kind: "source", title: "data", text: "value\n100\n120", mediaType: "text/csv" }, { name: "data.csv", mediaType: "text/csv", bytes: new TextEncoder().encode("value\n100\n120") }, 1024);
  fixture.outputs.set("/work/output/result.csv", new TextEncoder().encode("mean\n110"));
  const run = createPythonRunner(config, fixture.dependencies);
  const tool = createRunPythonTool(() => store, run);
  const ctx = { sessionManager: SessionManager.inMemory() } as unknown as Parameters<ToolDefinition["execute"]>[4];
  const result = await tool.execute("file-input", { title: "mean", code: "print('mean=110')", material_ids: [data.id], output_files: ["result.csv"] }, undefined, undefined, ctx);
  assert.match(JSON.stringify(result.content), /mean=110/); assert.equal(store.get("m3").title, "result.csv");
  const options = fixture.getOptions();
  assert.deepEqual(options.networkPolicy, { defaultAction: "deny", egress: [] });
  assert.deepEqual(options.resource, { cpu: "1", memory: "1Gi" });
  assert.equal(options.volumes, undefined); assert.equal(options.env, undefined);
  assert.equal(options.timeoutSeconds, 300);
  assert.equal(fixture.killed(), 1); assert.equal(fixture.closed(), 1);
  assert.ok(fixture.written.some(entry => entry.path === "/work/input/m1.original"));
  assert.doesNotMatch(JSON.stringify(fixture.written), /sandbox-secret/);
});

test("代码异常保存计算记录后抛出可修正错误，后续调用拥有新沙箱", async () => {
  const fixture = sandboxFixture();
  fixture.dependencies.interpreter = async () => ({ codes: { run: async () => ({ logs: { stdout: [], stderr: [] }, result: [], error: {
    name: "NameError", value: "name 'missing' is not defined", traceback: ["line 1: print(missing)"], timestamp: 1,
  } }) } });
  const store = new ResearchWorkspace();
  const tool = createRunPythonTool(() => store, createPythonRunner(config, fixture.dependencies));
  const ctx = { sessionManager: SessionManager.inMemory() } as unknown as Parameters<ToolDefinition["execute"]>[4];
  await assert.rejects(tool.execute("id", { title: "test", code: "print(missing)" }, undefined, undefined, ctx), /PYTHON_ERROR.*NameError.*m1/s);
  assert.equal(store.get("m1").kind, "calculation");
  assert.match(store.get("m1").text, /print\(missing\)/);
  assert.equal(fixture.killed(), 1); assert.equal(fixture.closed(), 1);
});

test("取消计算会请求删除真实运行资源；输出过多时也终止沙箱", async () => {
  const fixture = sandboxFixture();
  let running!: () => void;
  const started = new Promise<void>(resolve => { running = resolve; });
  fixture.dependencies.interpreter = async () => ({ codes: { run: async (_code, options) => {
    running();
    return new Promise((_resolve, reject) => options!.signal!.addEventListener("abort", () => reject(options!.signal!.reason), { once: true }));
  } } });
  const controller = new AbortController();
  const result = createPythonRunner(config, fixture.dependencies)({ code: "while True: pass", materials: [], outputFiles: [] }, controller.signal);
  await started; controller.abort();
  await assert.rejects(result, { name: "AbortError" });
  assert.equal(fixture.killed(), 1); assert.equal(fixture.closed(), 1);

  const overflow = sandboxFixture();
  overflow.dependencies.interpreter = async () => ({ codes: { run: async (_code, options) => {
    await options?.handlers?.onStdout?.({ text: "x".repeat(200_001), timestamp: 1 });
    options!.signal!.throwIfAborted();
    throw new Error("unreachable");
  } } });
  await assert.rejects(createPythonRunner(config, overflow.dependencies)({ code: "print(...) ", materials: [], outputFiles: [] }), /OUTPUT_TOO_LARGE/);
  assert.equal(overflow.killed(), 1); assert.equal(overflow.closed(), 1);
});

test("缺少输出文件仍删除沙箱；清理失败明确报告且关闭客户端", async () => {
  const fixture = sandboxFixture();
  await assert.rejects(createPythonRunner(config, fixture.dependencies)({ code: "print(1)", materials: [], outputFiles: ["missing.csv"] }), /OUTPUT_FILE_INVALID/);
  assert.equal(fixture.killed(), 1); assert.equal(fixture.closed(), 1);
  fixture.sandbox.kill = async () => { throw new Error("secret-transport-info"); };
  await assert.rejects(createPythonRunner(config, fixture.dependencies)({ code: "print(1)", materials: [], outputFiles: [] }), /SANDBOX_CLEANUP_FAILED/);
  assert.equal(fixture.closed(), 2);
});

test("Python 阶段覆盖实际操作，进度与最终计算材料分开", async () => {
  const fixture = sandboxFixture();
  fixture.outputs.set("/work/output/result.csv", new TextEncoder().encode("mean\n110"));
  const store = new ResearchWorkspace();
  const tool = createRunPythonTool(() => store, createPythonRunner(config, fixture.dependencies));
  const ctx = { sessionManager: SessionManager.inMemory() } as unknown as Parameters<ToolDefinition["execute"]>[4];
  const phases: string[] = [];
  await tool.execute("python-progress", { title: "Mean", code: "print(110)", output_files: ["result.csv"] }, undefined, update => {
    const progress = (update.details as ResearchToolDetails).progress!;
    assert.equal(update.content[0]?.type, "text"); phases.push(progress.phase);
  }, ctx);
  assert.deepEqual(phases, ["preparing", "uploading", "running", "collecting", "cleaning_up"]);
  assert.doesNotMatch(store.get("m1").text, /正在|"progress"/);
  assert.equal(fixture.killed(), 1); assert.equal(fixture.closed(), 1);
});

for (const phase of ["uploading", "collecting"] as const) {
  test(`Python ${phase} 期间取消：停止阶段与材料保存，忽略迟到结果`, async () => {
    const fixture = sandboxFixture();
    let start!: () => void, finish!: () => void;
    const started = new Promise<void>(resolve => { start = resolve; });
    const pending = new Promise<void>(resolve => { finish = resolve; });
    fixture.outputs.set("/work/output/result.csv", new TextEncoder().encode("mean\n110"));
    if (phase === "uploading") fixture.sandbox.files.writeFiles = async () => { start(); await pending; };
    else fixture.sandbox.files.readBytes = async () => { start(); await pending; return new TextEncoder().encode("mean\n110"); };
    const store = new ResearchWorkspace();
    const tool = createRunPythonTool(() => store, createPythonRunner(config, fixture.dependencies));
    const controller = new AbortController(), phases: string[] = [];
    const ctx = { sessionManager: SessionManager.inMemory() } as unknown as Parameters<ToolDefinition["execute"]>[4];
    const operation = tool.execute("python-cancel", { title: "Mean", code: "print(110)", output_files: ["result.csv"] }, controller.signal,
      update => phases.push((update.details as ResearchToolDetails).progress!.phase), ctx);
    const rejected = assert.rejects(operation, /操作已取消/);
    await started; controller.abort(); await rejected;
    finish(); await pending;
    assert.deepEqual(phases, phase === "uploading" ? ["preparing", "uploading"] : ["preparing", "uploading", "running", "collecting"]);
    assert.equal(store.get("m1").calculation?.files[0]?.status, "cancelled");
    assert.equal(store.get("m1").calculation?.cleanup, "delete_accepted");
    assert.throws(() => store.get("m2"), /MATERIAL_NOT_FOUND/);
    assert.equal(fixture.killed(), 1); assert.equal(fixture.closed(), 1);
  });
}

test("取消时保留删除异常，客户端关闭失败也继续关闭连接", async () => {
  const fixture = sandboxFixture();
  const create = fixture.dependencies.create!;
  let transportClosed = false;
  fixture.dependencies.create = async options => {
    const connection = options.connectionConfig!;
    assert.ok("closeTransport" in connection);
    const close = connection.closeTransport.bind(connection);
    connection.closeTransport = async () => { transportClosed = true; await close(); };
    return create(options);
  };
  fixture.sandbox.kill = async () => { throw new Error("secret-cleanup-response"); };
  fixture.sandbox.close = async () => { throw new Error("secret-close-response"); };
  const controller = new AbortController();
  const store = new ResearchWorkspace();
  const tool = createRunPythonTool(() => store, createPythonRunner(config, fixture.dependencies));
  const ctx = { sessionManager: SessionManager.inMemory() } as unknown as Parameters<ToolDefinition["execute"]>[4];
  await assert.rejects(tool.execute("cancel-cleanup", { title: "Mean", code: "print(110)" }, controller.signal, update => {
    if ((update.details as ResearchToolDetails).progress?.phase === "running") controller.abort();
  }, ctx), error => error instanceof Error && /SANDBOX_CLEANUP_FAILED/.test(error.message) && !/secret-|操作已取消/.test(error.message));
  assert.equal(transportClosed, true);
  assert.equal(store.get("m1").calculation?.execution, "cancelled");
  assert.equal(store.get("m1").calculation?.cleanup, "failed");
});

test("真实 Pi：取消计算等待清理结束，期间停止普通进度", async () => {
  const fixture = sandboxFixture();
  let start!: () => void, cleanupStarted!: () => void, finish!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const cleaning = new Promise<void>(resolve => { cleanupStarted = resolve; });
  const cleanup = new Promise<void>(resolve => { finish = resolve; });
  fixture.dependencies.interpreter = async () => ({ codes: { run: async (_code, options) => {
    start();
    return new Promise((_resolve, reject) => options!.signal!.addEventListener("abort", () => reject(options!.signal!.reason), { once: true }));
  } } });
  const kill = fixture.sandbox.kill;
  fixture.sandbox.kill = async () => { cleanupStarted(); await cleanup; await kill(); };
  const server = modelServer();
  server.toolCalls.push({ name: "run_python", args: { title: "Long calculation", code: "while True: pass" } });
  const session = await createSession(selection(), { network: server.network, research: { sandbox: config }, researchDependencies: { sandbox: fixture.dependencies } });
  const phases: string[] = [], ends: boolean[] = [];
  const unsubscribe = session.subscribe(event => {
    if (event.type === "tool_execution_update") phases.push(event.partialResult.details.progress.phase);
    if (event.type === "tool_execution_end") {
      ends.push(event.isError);
      assert.equal(event.result.details.calculation.execution, "cancelled");
      assert.equal(event.result.details.calculation.cleanup, "delete_accepted");
      assert.equal(event.result.details.calculation.finished, true);
    }
  });
  try {
    const prompt = session.prompt("Run the calculation.");
    await started;
    let abortFinished = false;
    const abort = session.abort().then(() => { abortFinished = true; });
    await cleaning;
    assert.equal(abortFinished, false); assert.deepEqual(ends, []);
    finish(); await abort; await prompt;
    assert.deepEqual(phases, ["preparing", "uploading", "running"]);
    assert.deepEqual(ends, [true]); assert.equal(session.isIdle, true);
    assert.equal(fixture.killed(), 1); assert.equal(fixture.closed(), 1);
  } finally { finish(); unsubscribe(); session.dispose(); }
});
