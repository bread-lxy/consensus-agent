import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { SessionManager, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { SandboxApiException } from "@alibaba-group/opensandbox";
import { MemoryFileStore, type FileStore } from "../../src/research/file-store.js";
import { ResearchWorkspace } from "../../src/research/workspace.js";
import { ResearchState } from "../../src/research/state.js";
import { defaultResearchLimits, CALCULATION_RECORD_BYTES } from "../../src/research/limits.js";
import { createPythonRunner } from "../../src/research/python.js";
import { createRunPythonTool } from "../../src/tools/run-python.js";
import { createResearchToolset } from "../../src/tools/index.js";
import { createSession } from "../../src/agent.js";
import { modelServer, selection } from "../fixtures/model-server.js";
import { sandboxFixture } from "../fixtures/research-sandbox.js";

const scope = { ownerId: "owner-a", sessionId: "session-a" };
const config = { baseUrl: "http://sandbox.internal:8080", image: "test:1" };
const encoded = (value: string) => new TextEncoder().encode(value);
const context = () => ({ sessionManager: SessionManager.inMemory() }) as unknown as Parameters<ToolDefinition["execute"]>[4];
function run(store: ResearchWorkspace, fixture = sandboxFixture()) {
  const tool = createRunPythonTool(() => store, createPythonRunner(config, fixture.dependencies, store.limits.maxOutputBytes));
  return { fixture, execute: (names: string[], signal?: AbortSignal) => tool.execute("calculation-call", { title: "calculation", code: "print(110)", output_files: names }, signal, undefined, context()) };
}

test("文件存储完整发布、复制 Buffer、隔离用户和会话，并发容量检查及删除释放容量", async () => {
  const files = new MemoryFileStore(), bytes = Buffer.from("1234");
  const limits = { maxFileBytes: 4, maxSessionBytes: 6 };
  const ref = await files.put(scope, { name: "a.csv", mediaType: "text/csv", bytes }, limits);
  bytes[0] = 0;
  const stored = await files.read(scope, ref.id);
  assert.equal(new TextDecoder().decode(stored), "1234");
  stored[0] = 0;
  assert.equal(new TextDecoder().decode(await files.read(scope, ref.id)), "1234");
  assert.equal(ref.sha256, createHash("sha256").update("1234").digest("hex"));
  for (const other of [{ ...scope, ownerId: "owner-b" }, { ...scope, sessionId: "session-b" }]) {
    await assert.rejects(files.read(other, ref.id), /FILE_NOT_FOUND/);
    await files.delete(other, ref.id);
  }
  await assert.rejects(files.put(scope, { name: "big.csv", mediaType: "text/csv", bytes: encoded("12345") }, limits), /FILE_TOO_LARGE/);
  const results = await Promise.allSettled(["b", "c"].map(name => files.put(scope, { name, mediaType: "text/plain", bytes: encoded("12") }, limits)));
  assert.equal(results.filter(item => item.status === "fulfilled").length, 1);
  await files.delete(scope, ref.id);
  await assert.rejects(files.read(scope, ref.id), /FILE_NOT_FOUND/);
  await files.put(scope, { name: "d", mediaType: "text/plain", bytes: encoded("1234") }, limits);
  await assert.rejects(files.put(scope, { name: "cancelled", mediaType: "text/plain", bytes: encoded("1") }, limits, AbortSignal.abort()), { name: "AbortError" });
});

test("298 份材料后计算完成：a.csv 可读取，b.csv 无材料 ID，记录显示部分保存", async () => {
  const store = new ResearchWorkspace();
  for (let i = 0; i < 298; i++) store.add({ kind: "note", title: "existing", text: "evidence" });
  const app = run(store);
  app.fixture.outputs.set("/work/output/a.csv", encoded("a\n1"));
  app.fixture.outputs.set("/work/output/b.csv", encoded("b\n2"));
  const response = await app.execute(["a.csv", "b.csv"]);
  assert.match(JSON.stringify(response.content), /partially_saved/);
  const record = store.get("m299").calculation!;
  assert.equal(record.execution, "succeeded"); assert.equal(record.cleanup, "delete_accepted");
  assert.deepEqual(record.files[0], { name: "a.csv", status: "saved", material_id: "m300" });
  assert.equal(record.files[1]?.status, "failed"); assert.equal(record.files[1]?.material_id, undefined);
  assert.match(record.files[1]?.reason ?? "", /WORKSPACE_FULL/);
  assert.equal((await store.readContent("m300")).lines[1]?.text, "1");
  assert.throws(() => store.get("m301"), /MATERIAL_NOT_FOUND/);
  assert.equal(app.fixture.killed(), 1);
  const restored = new ResearchWorkspace(store.scope, store.files);
  restored.restoreState(store.exportState());
  assert.deepEqual(restored.calculationSummary("m299"), store.calculationSummary("m299"));
});

test("文件总容量不足时保留成功项；计算记录不占用文件容量", async () => {
  const store = new ResearchWorkspace(scope, new MemoryFileStore(), { ...defaultResearchLimits, maxFileBytes: 3 });
  const app = run(store);
  app.fixture.outputs.set("/work/output/a.csv", encoded("a\n1"));
  app.fixture.outputs.set("/work/output/b.csv", encoded("b\n2"));
  await app.execute(["a.csv", "b.csv"]);
  assert.equal(store.get("m1").calculation?.files[0]?.status, "saved");
  assert.match(store.get("m1").calculation?.files[1]?.reason ?? "", /FILE_STORAGE_FULL/);
  assert.equal((await store.readFile(store.get("m2"))).length, 3);
});

test("单文件保存失败释放预留，后续独立文件继续处理，沙箱最后删除", async () => {
  const backing = new MemoryFileStore(), order: string[] = [];
  const files: FileStore = {
    put: async (scope, file, limits, signal) => {
      order.push(file.name);
      if (file.name === "a.csv") throw new Error("interrupted-secret-response");
      return backing.put(scope, file, limits, signal);
    }, read: (...args) => backing.read(...args), delete: (...args) => backing.delete(...args),
  };
  const store = new ResearchWorkspace(scope, files, { ...defaultResearchLimits, maxMaterials: 2 });
  const app = run(store);
  app.fixture.outputs.set("/work/output/a.csv", encoded("a")); app.fixture.outputs.set("/work/output/b.csv", encoded("b"));
  const kill = app.fixture.sandbox.kill;
  app.fixture.sandbox.kill = async () => { order.push("delete"); await kill(); };
  await app.execute(["a.csv", "b.csv"]);
  assert.deepEqual(order, ["a.csv", "b.csv", "delete"]);
  const record = store.get("m1").calculation!;
  assert.equal(record.files[0]?.status, "failed"); assert.equal(record.files[0]?.material_id, undefined);
  assert.equal(record.files[1]?.material_id, "m2");
  assert.doesNotMatch(JSON.stringify(record), /secret-response/);
  assert.equal(new TextDecoder().decode(await store.readFile(store.get("m2"))), "b");
});

test("文件传输返回不完整内容时不保存半成品，继续处理后续文件", async () => {
  const store = new ResearchWorkspace(), app = run(store);
  app.fixture.outputs.set("/work/output/a.csv", encoded("complete"));
  app.fixture.outputs.set("/work/output/b.csv", encoded("b"));
  const read = app.fixture.sandbox.files.readBytes;
  app.fixture.sandbox.files.readBytes = async (path, options) => path.endsWith("a.csv") ? encoded("part") : read(path, options);
  await app.execute(["a.csv", "b.csv"]);
  assert.match(store.get("m1").calculation?.files[0]?.reason ?? "", /OUTPUT_FILE_INCOMPLETE/);
  assert.equal(store.get("m1").calculation?.files[0]?.material_id, undefined);
  assert.equal(store.get("m2").title, "b.csv");
});

test("沙箱文件服务错误逐项记录后仍抛出，已经保存的成果可读取", async () => {
  const store = new ResearchWorkspace(), app = run(store);
  app.fixture.outputs.set("/work/output/a.csv", encoded("a")); app.fixture.outputs.set("/work/output/b.csv", encoded("b"));
  const read = app.fixture.sandbox.files.readBytes;
  app.fixture.sandbox.files.readBytes = async (path, options) => {
    if (path.endsWith("b.csv")) throw new SandboxApiException({ message: "secret-service", statusCode: 403 });
    return read(path, options);
  };
  await assert.rejects(app.execute(["a.csv", "b.csv"]), /SANDBOX_ACCESS_DENIED.*m1/);
  const record = store.get("m1").calculation!;
  assert.equal(record.execution, "succeeded"); assert.equal(record.cleanup, "delete_accepted");
  assert.deepEqual(record.files.map(file => file.status), ["saved", "failed"]);
  assert.doesNotMatch(JSON.stringify(record), /secret-service/);
  assert.equal(new TextDecoder().decode(await store.readFile(store.get("m2"))), "a");
  const restored = new ResearchWorkspace(store.scope, store.files);
  restored.restoreState(store.exportState());
  assert.equal(restored.get("m1").text, store.get("m1").text);
});

test("预留材料名额阻止并发超量，保存未完成时不可读取材料或导出快照", async () => {
  const backing = new MemoryFileStore();
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const files: FileStore = { put: async (...args) => { await pending; return backing.put(...args); }, read: (...args) => backing.read(...args), delete: (...args) => backing.delete(...args) };
  const store = new ResearchWorkspace(scope, files, { ...defaultResearchLimits, maxMaterials: 1 });
  const saving = store.addArtifact("unused-record", "a.csv", encoded("123"));
  assert.throws(() => store.get("m1"), /MATERIAL_NOT_FOUND/);
  assert.throws(() => store.add({ kind: "note", title: "another", text: "n" }), /WORKSPACE_FULL/);
  assert.throws(() => store.exportState(), /仍在执行/);
  finish(); assert.equal((await saving).id, "m1");
});

test("正文预算独立于文件字节，计算预留失败时不创建沙箱，单文件和读取上限分别生效", async () => {
  const small = new ResearchWorkspace(scope, new MemoryFileStore(), { ...defaultResearchLimits, maxTextBytes: 20 });
  await small.addFile({ kind: "source", title: "large bytes", text: "brief" }, { name: "source", mediaType: "text/plain", bytes: new Uint8Array(1000) }, 1000);
  assert.throws(() => small.add({ kind: "note", title: "long", text: "x".repeat(20) }), /WORKSPACE_FULL/);
  const app = run(small);
  await assert.rejects(app.execute([]), /WORKSPACE_FULL/); assert.equal(app.fixture.getOptions(), undefined);
  const store = new ResearchWorkspace(scope, new MemoryFileStore(), { ...defaultResearchLimits, maxOutputBytes: 1000, maxReadChars: 400 });
  const computation = run(store);
  computation.fixture.outputs.set("/work/output/big.csv", encoded("x".repeat(1001)));
  computation.fixture.outputs.set("/work/output/small.csv", encoded("x".repeat(900)));
  await computation.execute(["big.csv", "small.csv"]);
  assert.equal(store.get("m1").calculation?.files[0]?.status, "failed");
  const first = await store.readContent("m2", 1, 160), second = await store.readContent("m2", first.next_line!, 160);
  assert.equal(first.lines[0]?.text.length, 400); assert.equal(second.lines[0]?.text.length, 400); assert.equal(second.next_line, 3);
  assert.equal((await store.readContent("m2", 3)).lines[0]?.text.length, 100);
  assert.ok(CALCULATION_RECORD_BYTES > store.get("m1").text.length);
});

test("取消转存保留此前成功文件，当前及后续文件标记取消，不发布半个文件", async () => {
  const backing = new MemoryFileStore(), controller = new AbortController(), attempted: string[] = [];
  const files: FileStore = {
    put: async (...args) => { attempted.push(args[1].name); if (args[1].name === "b.csv") controller.abort(); return backing.put(...args); },
    read: (...args) => backing.read(...args), delete: (...args) => backing.delete(...args),
  };
  const store = new ResearchWorkspace(scope, files), app = run(store);
  for (const name of ["a.csv", "b.csv", "c.csv"]) app.fixture.outputs.set(`/work/output/${name}`, encoded(name));
  await assert.rejects(app.execute(["a.csv", "b.csv", "c.csv"], controller.signal), /操作已取消.*m1/);
  const record = store.get("m1").calculation!;
  assert.equal(record.execution, "succeeded"); assert.equal(record.finished, true); assert.equal(record.cleanup, "delete_accepted");
  assert.deepEqual(record.files.map(item => item.status), ["saved", "cancelled", "cancelled"]);
  assert.deepEqual(attempted, ["a.csv", "b.csv"]);
  assert.equal(new TextDecoder().decode(await store.readFile(store.get("m2"))), "a.csv");
  assert.throws(() => store.get("m3"), /MATERIAL_NOT_FOUND/);
});

test("计算文件仅摘要参与检索，全文按需分页；快照不含字节且恢复受用户与会话范围限制", async () => {
  const files = new MemoryFileStore(), store = new ResearchWorkspace(scope, files), app = run(store);
  app.fixture.outputs.set("/work/output/a.csv", encoded("x".repeat(2200) + "unique-tail"));
  await app.execute(["a.csv"]);
  const index = store.search("unique-tail", "artifact"); assert.equal(index.total, 0); assert.match(index.search_scope, /前 2000/);
  assert.match((await store.readContent("m2")).lines.map(row => row.text).join(""), /unique-tail/);
  const snapshot = JSON.parse(JSON.stringify(store.exportState()));
  assert.doesNotMatch(JSON.stringify(snapshot), /unique-tail|"bytes"|"original"/);
  const restored = new ResearchWorkspace(scope, files); restored.restoreState(snapshot);
  assert.match((await restored.readContent("m2")).lines.map(row => row.text).join(""), /unique-tail/);
  assert.deepEqual(restored.calculationSummary("m1"), store.calculationSummary("m1"));
  assert.equal(restored.add({ kind: "note", title: "next", text: "next" }).id, "m3");
  assert.throws(() => new ResearchWorkspace({ ...scope, ownerId: "other" }, files).restoreState(snapshot), /同一用户/);
  const missingFiles = new ResearchWorkspace(scope); missingFiles.restoreState(snapshot);
  await assert.rejects(missingFiles.readContent("m2"), /FILE_NOT_FOUND/);
  const bad = structuredClone(snapshot); bad.materials[0].references = ["m999"];
  const empty = new ResearchWorkspace(scope, files);
  assert.throws(() => empty.restoreState(bad), /引用无效/); assert.equal(empty.search("", undefined).total, 0);
  const badFile = structuredClone(snapshot); badFile.materials[0].calculation.files[0].material_id = "m999";
  assert.throws(() => empty.restoreState(badFile), /不一致/);
  const state = new ResearchState(files);
  assert.deepEqual(state.exportState(scope).materials, []);
  state.restoreState(scope, snapshot);
  assert.throws(() => state.workspace(scope, { ...defaultResearchLimits, maxMaterials: 100 }), /容量配置不一致/);
});

test("原始 CSV 与计算生成 CSV 均通过文件引用再次传入 Python，计算记录保持稳定", async () => {
  const state = new ResearchState(), fixture = sandboxFixture(), ctx = context();
  const toolset = createResearchToolset({ sandbox: config }, false, { state, sandbox: fixture.dependencies, network: {
    resolve: async () => [{ address: "93.184.216.34", family: 4 }], send: async () => new Response("value\n100\n120", { headers: { "content-type": "text/csv" } }),
  } }, scope.ownerId);
  const invoke = (name: string, args: Record<string, unknown>, id: string) => toolset.tools.find(tool => tool.name === name)!.execute(id, args, undefined, undefined, ctx);
  await invoke("read_source", { url: "https://data.example/input.csv" }, "source");
  fixture.outputs.set("/work/output/result.csv", encoded("mean\n110"));
  await invoke("run_python", { title: "mean", code: "print(110)", material_ids: ["m1"], output_files: ["result.csv"] }, "first");
  const store = state.workspace({ ownerId: scope.ownerId, sessionId: ctx.sessionManager.getSessionId() });
  const firstRecord = store.get("m2").text;
  await invoke("run_python", { title: "reuse", code: "print(110)", material_ids: ["m3"] }, "second");
  assert.equal(new TextDecoder().decode(fixture.written.find(entry => entry.path === "/work/input/m1.original")!.data as Uint8Array), "value\n100\n120");
  assert.equal(new TextDecoder().decode(fixture.written.find(entry => entry.path === "/work/input/m3.original")!.data as Uint8Array), "mean\n110");
  assert.equal(store.get("m2").text, firstRecord);
  assert.equal(store.get("m4").calculation?.inputs[0], "m3");
  const manifests = fixture.written.filter(entry => entry.path === "/work/input/manifest.json").map(entry => JSON.parse(entry.data as string));
  assert.equal(manifests[0][0].text_scope, "full");
  assert.equal(manifests[1][0].text_scope, "preview");
  assert.equal(manifests[1][0].original_path, "/work/input/m3.original");
});

test("真实 Pi：清理失败保持错误状态，扩展按调用 ID 附加已保存文件，details 不发送给模型", async () => {
  const state = new ResearchState(), fixture = sandboxFixture(), server = modelServer();
  fixture.outputs.set("/work/output/a.csv", encoded("mean\n110"));
  fixture.sandbox.kill = async () => { throw new Error("secret-cleanup"); };
  server.toolCalls.push({ name: "run_python", args: { title: "mean", code: "print(110)", output_files: ["a.csv"] } });
  const selected = selection();
  const session = await createSession(selected, { network: server.network, research: { sandbox: config }, researchDependencies: { sandbox: fixture.dependencies, state } });
  const events: string[] = [];
  session.subscribe(event => {
    if (event.type === "tool_execution_update") events.push(event.toolCallId);
    if (event.type === "tool_execution_end") {
      assert.ok(events.includes(event.toolCallId));
      assert.equal(event.isError, true);
      assert.equal(event.result.details.calculation.cleanup, "failed");
      assert.equal(event.result.details.calculation.output_files[0].material_id, "m2");
    }
  });
  try {
    await session.prompt("compute");
    const result = session.messages.find(message => message.role === "toolResult");
    assert.equal(result?.role, "toolResult"); assert.equal(result?.isError, true);
    assert.match(JSON.stringify(result?.content), /SANDBOX_CLEANUP_FAILED.*m1/);
    assert.doesNotMatch(JSON.stringify(server.requests), /partially_saved|all_saved|secret-cleanup|正在转存/);
    const snapshot = state.exportState({ ownerId: selected.connection.ownerId, sessionId: session.sessionId });
    assert.equal(snapshot.materials[0]?.calculation?.finished, true);
    const other = state.workspace({ ownerId: "other", sessionId: session.sessionId });
    assert.throws(() => other.get("m2"), /MATERIAL_NOT_FOUND/);
    await assert.rejects(state.files.read(other.scope, snapshot.materials[1]!.file!.id), /FILE_NOT_FOUND/);
  } finally { session.dispose(); }
});

test("真实 Pi：代码失败保留日志与文件，服务认证失败保留记录及修复指引", async () => {
  for (const failure of ["code", "auth"] as const) {
    const fixture = sandboxFixture(), server = modelServer();
    if (failure === "auth") fixture.dependencies.create = async () => { throw new SandboxApiException({ message: "secret-key", statusCode: 401 }); };
    else {
      fixture.outputs.set("/work/output/a.csv", encoded("partial-data"));
      fixture.dependencies.interpreter = async () => ({ codes: { run: async (_code, options) => {
        await options?.handlers?.onStdout?.({ text: "before failure", timestamp: 1 });
        return { logs: { stdout: [], stderr: [] }, result: [], error: { name: "ValueError", value: "bad input", traceback: ["line 2"], timestamp: 1 } };
      } } });
    }
    server.toolCalls.push({ name: "run_python", args: { title: failure, code: "print(1)", output_files: ["a.csv"] } });
    const session = await createSession(selection(), { network: server.network, research: { sandbox: config }, researchDependencies: { sandbox: fixture.dependencies } });
    try {
      await session.prompt("compute");
      const result = session.messages.find(message => message.role === "toolResult");
      assert.equal(result?.role, "toolResult"); assert.equal(result?.isError, true);
      const calculation = (result?.details as { calculation: { execution: string; cleanup: string; output_files: { status: string }[] } }).calculation;
      assert.equal(calculation.execution, "failed");
      assert.equal(calculation.cleanup, failure === "auth" ? "not_created" : "delete_accepted");
      assert.equal(calculation.output_files[0]?.status, failure === "auth" ? "failed" : "saved");
      assert.match(JSON.stringify(result?.content), failure === "auth" ? /SANDBOX_ACCESS_DENIED.*密钥.*m1/ : /PYTHON_ERROR.*ValueError.*m1/);
      assert.doesNotMatch(JSON.stringify(result), /secret-key/);
    } finally { session.dispose(); }
  }
});
