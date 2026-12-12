import test from "node:test";
import assert from "node:assert/strict";
import { createRenderPythonRunner } from "../../src/research/render-python.js";
import { loadResearchConfig } from "../../src/research/config.js";
import { createResearchTools } from "../../src/tools/index.js";
import type { PythonObserver } from "../../src/research/python.js";
import { ResearchWorkspace } from "../../src/research/workspace.js";

const config = { provider: "render" as const, baseUrl: "https://compute.example/", apiKey: "test-only-".repeat(4) };
function observer() {
  const saved: string[] = [], failed: string[] = [], cleanup: string[] = [], created: string[] = [];
  const value: PythonObserver = {
    created: async id => { created.push(id); }, readInput: async () => new Uint8Array([1, 2, 3]),
    execution() {}, interrupted() {}, saveFile: async name => { saved.push(name); },
    fileFailed: name => { failed.push(name); }, cleanup: status => { cleanup.push(status); },
  };
  return { value, saved, failed, cleanup, created };
}
function transport(handler?: (url: URL, init: RequestInit) => Promise<Response | undefined>) {
  const calls: { url: URL; init: RequestInit }[] = [];
  const send: typeof fetch = async (url, init = {}) => {
    const target = new URL(String(url)); calls.push({ url: target, init });
    assert.equal((init.headers as Record<string, string>).Authorization, `Bearer ${config.apiKey}`);
    assert.equal(init.redirect, "error");
    const custom = await handler?.(target, init); if (custom) return custom;
    if (init.method === "DELETE") return new Response(null, { status: 204 });
    if (target.pathname.endsWith("/heartbeat")) return new Response(null, { status: 204 });
    if (target.pathname.endsWith("/run")) return Response.json({ text: "42" });
    if (target.pathname.includes("/input/")) return new Response(null, { status: 204 });
    if (target.pathname.includes("/files/")) return new Response("value\n42\n");
    return Response.json({ protocol: "consensus-python/1", expiresAt: new Date(Date.now() + 30_000).toISOString(), leaseSeconds: 30 }, { status: 201 });
  };
  return { calls, send };
}

test("Render 计算保持材料路径、文件逐项保存和进度契约", async () => {
  const probe = observer();
  const net = transport(async url => url.pathname.endsWith("/missing.csv") ? new Response(null, { status: 404 }) : undefined);
  const workspace = new ResearchWorkspace();
  const material = workspace.add({ kind: "source", title: "input", text: "a,b\n1,2" });
  const phases: string[] = [];
  const result = await createRenderPythonRunner(config, undefined, net.send)({ code: "print(42)", materials: [material], outputFiles: ["missing.csv", "result.csv"] }, undefined, phase => phases.push(phase), probe.value);
  assert.equal(result.text, "42");
  assert.deepEqual(probe.saved, ["result.csv"]); assert.deepEqual(probe.failed, ["missing.csv"]);
  assert.deepEqual(probe.cleanup, ["delete_accepted"]);
  assert.equal(probe.created[0], probe.created[1]);
  assert.deepEqual(phases, ["preparing", "uploading", "running", "collecting", "cleaning_up"]);
  const manifest = net.calls.find(call => call.url.pathname.endsWith("/manifest.json"))!;
  assert.equal(JSON.parse(String(manifest.init.body))[0].text_path, "/work/input/m1.txt");
  assert.equal(net.calls.at(-1)?.init.method, "DELETE");
});

test("取消执行使用独立清理信号，确认远端结束后返回", async () => {
  const abort = new AbortController(), probe = observer();
  const net = transport(async (url, init) => {
    if (url.pathname.endsWith("/run")) { abort.abort(); throw init.signal!.reason; }
    if (init.method === "DELETE") assert.equal(init.signal?.aborted, false);
    return undefined;
  });
  await assert.rejects(createRenderPythonRunner(config, undefined, net.send)({ code: "while True: pass", materials: [], outputFiles: [] }, abort.signal, undefined, probe.value), { name: "AbortError" });
  assert.deepEqual(probe.cleanup, ["delete_accepted"]);
  assert.equal(net.calls.filter(call => call.url.pathname.endsWith("/run")).length, 1);
});

test("创建响应丢失仍删除预先保存的 ID，清理失败不会标记成功", async () => {
  const probe = observer();
  const net = transport(async (_url, init) => { if (init.method === "PUT") throw new Error("connection lost"); return undefined; });
  await assert.rejects(createRenderPythonRunner(config, undefined, net.send)({ code: "pass", materials: [], outputFiles: [] }, undefined, undefined, probe.value));
  assert.equal(net.calls.at(-1)?.url.pathname, `/v1/jobs/${probe.created[0]}`);
  assert.deepEqual(probe.cleanup, ["delete_accepted"]);
  const broken = observer(), failing = transport(async (_url, init) => init.method === "DELETE" ? new Response(null, { status: 503 }) : undefined);
  await assert.rejects(createRenderPythonRunner(config, undefined, failing.send)({ code: "pass", materials: [], outputFiles: [] }, undefined, undefined, broken.value), /SANDBOX_CLEANUP_UNCONFIRMED/);
  assert.deepEqual(broken.cleanup, ["unconfirmed"]);
});

test("保存执行 ID 失败不会创建远端计算，取消后的文件不会继续保存", async () => {
  const probe = observer(), net = transport();
  probe.value.created = async () => { throw new Error("database unavailable"); };
  await assert.rejects(createRenderPythonRunner(config, undefined, net.send)({ code: "pass", materials: [], outputFiles: [] }, undefined, undefined, probe.value));
  assert.equal(net.calls.length, 0); assert.deepEqual(probe.cleanup, ["not_created"]);
  const abort = new AbortController(), second = observer();
  second.value.saveFile = async name => { second.saved.push(name); abort.abort(); };
  await assert.rejects(createRenderPythonRunner(config, undefined, net.send)({ code: "pass", materials: [], outputFiles: ["a.csv", "b.csv"] }, abort.signal, undefined, second.value));
  assert.deepEqual(second.saved, ["a.csv"]); assert.deepEqual(second.cleanup, ["delete_accepted"]);
});

test("超过文件容量和错误响应不会保存；返回正文限制独立于 Content-Length", async () => {
  const probe = observer();
  const net = transport(async url => url.pathname.includes("/files/") ? new Response("12345", { headers: { "Content-Length": "1" } }) : undefined);
  await createRenderPythonRunner(config, 4, net.send)({ code: "pass", materials: [], outputFiles: ["a.csv"] }, undefined, undefined, probe.value);
  assert.deepEqual(probe.saved, []); assert.deepEqual(probe.failed, ["a.csv"]);
  const invalid = transport(async url => url.pathname.endsWith("/run") ? Response.json({ text: "x".repeat(200_001) }) : undefined);
  await assert.rejects(createRenderPythonRunner(config, undefined, invalid.send)({ code: "pass", materials: [], outputFiles: [] }));
  assert.equal(invalid.calls.at(-1)?.init.method, "DELETE");
});

test("Render 配置显式启用并校验认证；旧 OpenSandbox 配置继续注册相同工具", () => {
  const render = loadResearchConfig({ RESEARCH_COMPUTE_PROVIDER: "render", RENDER_COMPUTE_BASE_URL: config.baseUrl, RENDER_COMPUTE_API_KEY: config.apiKey });
  assert.equal(render.sandbox?.provider, "render");
  assert.ok(createResearchTools(render).some(tool => tool.name === "run_python"));
  assert.throws(() => loadResearchConfig({ RESEARCH_COMPUTE_PROVIDER: "render" }));
  assert.throws(() => loadResearchConfig({ RESEARCH_COMPUTE_PROVIDER: "unknown" }));
  assert.throws(() => loadResearchConfig({ RESEARCH_COMPUTE_PROVIDER: "render", RENDER_COMPUTE_BASE_URL: "http://compute.example", RENDER_COMPUTE_API_KEY: config.apiKey }));
  const legacy = loadResearchConfig({ OPENSANDBOX_BASE_URL: "https://sandbox.example", OPENSANDBOX_IMAGE: "image:verified" });
  assert.ok(createResearchTools(legacy).some(tool => tool.name === "run_python"));
});

test("文件保存失败保留其他文件；服务连接失败保留文件后仍报告错误", async () => {
  const probe = observer(), net = transport();
  probe.value.saveFile = async name => { if (name === "a.csv") throw new Error("storage unavailable"); probe.saved.push(name); };
  await createRenderPythonRunner(config, undefined, net.send)({ code: "pass", materials: [], outputFiles: ["a.csv", "b.csv"] }, undefined, undefined, probe.value);
  assert.deepEqual(probe.saved, ["b.csv"]); assert.deepEqual(probe.failed, ["a.csv"]);
  const second = observer(), broken = transport(async url => url.pathname.endsWith("/a.csv") ? new Response(null, { status: 503 }) : undefined);
  await assert.rejects(createRenderPythonRunner(config, undefined, broken.send)({ code: "pass", materials: [], outputFiles: ["a.csv", "b.csv"] }, undefined, undefined, second.value), /SANDBOX_SERVICE_ERROR/);
  assert.deepEqual(second.saved, ["b.csv"]); assert.deepEqual(second.cleanup, ["delete_accepted"]);
});

test("进度回调异常仍执行远端清理", async () => {
  const probe = observer(), net = transport();
  await assert.rejects(createRenderPythonRunner(config, undefined, net.send)({ code: "pass", materials: [], outputFiles: [] }, undefined,
    phase => { if (phase === "cleaning_up") throw new Error("subscriber unavailable"); }, probe.value), /subscriber unavailable/);
  assert.deepEqual(probe.cleanup, ["delete_accepted"]);
});

test("长计算续期运行许可，结束后停止续期并等待远端清理", async () => {
  let finish: ((response: Response) => void) | undefined;
  const probe = observer(), net = transport(async (url, init) => {
    if (url.pathname.endsWith("/run")) return new Promise<Response>(resolve => { finish = resolve; });
    if (url.pathname.endsWith("/heartbeat")) {
      assert.equal(init.signal?.aborted, false);
      finish!(Response.json({ text: "renewed" }));
    }
    return undefined;
  });
  const result = await createRenderPythonRunner(config, undefined, net.send)({ code: "pass", materials: [], outputFiles: [] }, undefined, undefined, probe.value);
  assert.equal(result.text, "renewed");
  assert.equal((net.calls[0]!.init.headers as Record<string, string>)["X-Compute-Lease"], "renewable");
  const renewal = net.calls.find(call => call.url.pathname.endsWith("/heartbeat"))!;
  assert.ok(renewal); assert.equal(renewal.init.signal?.aborted, true);
  assert.equal(net.calls.at(-1)!.init.method, "DELETE");
  assert.deepEqual(probe.cleanup, ["delete_accepted"]);
});

test("连续续期失败会中断计算，使用独立信号删除远端任务", async () => {
  const probe = observer(), net = transport(async (url, init) => {
    if (url.pathname.endsWith("/run")) return new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
    });
    if (url.pathname.endsWith("/heartbeat")) return new Response(null, { status: 503 });
    if (init.method === "DELETE") assert.equal(init.signal?.aborted, false);
    return undefined;
  });
  await assert.rejects(createRenderPythonRunner(config, undefined, net.send)({ code: "pass", materials: [], outputFiles: [] }, undefined, undefined, probe.value), /SANDBOX_LEASE_LOST/);
  assert.equal(net.calls.filter(call => call.url.pathname.endsWith("/heartbeat")).length, 2);
  assert.equal(net.calls.at(-1)!.init.method, "DELETE");
  assert.deepEqual(probe.cleanup, ["delete_accepted"]);
});

test("计算服务没有确认续期协议时不执行代码，并清理已经创建的任务", async () => {
  const probe = observer(), net = transport(async (url, init) => init.method === "PUT" && !url.pathname.includes("/input/")
    ? Response.json({ protocol: "consensus-python/1", expiresAt: new Date(Date.now() + 300_000).toISOString() }, { status: 201 }) : undefined);
  await assert.rejects(createRenderPythonRunner(config, undefined, net.send)({ code: "pass", materials: [], outputFiles: [] }, undefined, undefined, probe.value));
  assert.equal(net.calls.some(call => call.url.pathname.endsWith("/run")), false);
  assert.equal(net.calls.at(-1)!.init.method, "DELETE");
  assert.deepEqual(probe.cleanup, ["delete_accepted"]);
});
