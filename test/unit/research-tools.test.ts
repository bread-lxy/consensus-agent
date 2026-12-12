import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { SessionManager, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createSession } from "../../src/agent.js";
import { createResearchTools } from "../../src/tools/index.js";
import { ResearchWorkspace } from "../../src/research/workspace.js";
import { loadResearchConfig } from "../../src/research/config.js";
import { modelServer, selection } from "../fixtures/model-server.js";

const html = `<!doctype html><html><head><title>Supply study</title><meta property="article:published_time" content="2025-01-03"></head><body><article><h1>Supply study</h1>
<p>${"Capacity increased while demand remained uncertain. ".repeat(20)}</p>
<table><thead><tr><th>Year</th><th>Capacity</th></tr></thead><tbody><tr><td>2024</td><td>120</td></tr></tbody></table>
<p><a href="/data.csv">Original data</a></p><script>throw new Error('SCRIPT_EXECUTED');</script></article></body></html>`;

function harness(options: { images?: boolean; config?: Parameters<typeof createResearchTools>[0]; send?: (request: Request) => Promise<Response> } = {}) {
  let requests = 0;
  const tools = createResearchTools(options.config, options.images ?? true, {
    network: { resolve: async () => [{ address: "93.184.216.34", family: 4 }], send: async request => {
      requests++; return options.send ? options.send(request) : new Response(html, { headers: { "content-type": "text/html" } });
    } },
  });
  const sessionManager = SessionManager.inMemory();
  const ctx = { sessionManager, model: { input: options.images === false ? ["text"] : ["text", "image"] } } as unknown as Parameters<ToolDefinition["execute"]>[4];
  const call = async (name: string, args: Record<string, unknown>, signal?: AbortSignal) => {
    const tool = tools.find(tool => tool.name === name)!;
    return tool.execute("test-call", args, signal, undefined, ctx);
  };
  const json = async (name: string, args: Record<string, unknown>) => {
    const result = await call(name, args);
    const content = result.content[0];
    assert.equal(content?.type, "text");
    return JSON.parse(content.type === "text" ? content.text : "");
  };
  return { tools, call, json, sessionManager, requests: () => requests };
}

test("静态网页保存原文、链接、表格和日期；缓存与更新快照保持不同材料 ID", async () => {
  const app = harness();
  const first = await app.json("read_source", { url: "https://source.example/report#section" });
  assert.equal(first.material_id, "m1");
  assert.equal(first.url, "https://source.example/report");
  assert.equal(first.published_at, "2025-01-03");
  assert.ok(first.retrieved_at.startsWith("20"));
  const text = first.lines.map((line: { text: string }) => line.text).join("\n");
  assert.match(text, /https:\/\/source.example\/data.csv/);
  assert.match(text, /Year.*Capacity/);
  assert.match(text, /2024.*120/);
  assert.doesNotMatch(text, /SCRIPT_EXECUTED/);
  const cached = await app.json("read_source", { url: "https://source.example/report" });
  assert.equal(cached.material_id, "m1"); assert.equal(cached.cached, true); assert.equal(app.requests(), 1);
  const refreshed = await app.json("read_source", { url: "https://source.example/report", refresh: true });
  assert.equal(refreshed.material_id, "m2"); assert.equal(app.requests(), 2);
  assert.equal(refreshed.sha256, first.sha256);
  const search = await app.json("search_materials", { query: "Capacity" });
  assert.equal(search.matches.length, 2); assert.equal(search.matches[0].kind, "source");
});

test("材料分页保持行号，笔记追加快照且引用必须属于当前会话", async () => {
  const workspace = new ResearchWorkspace();
  const material = workspace.add({ kind: "source", title: "long", text: "a".repeat(50_000), url: "https://source.example/data" });
  const first = workspace.read(material.id, 1, 160);
  assert.equal(first.next_line, 36);
  assert.equal(workspace.read(material.id, first.next_line!).lines[0]?.line, 36);
  const app = harness();
  await assert.rejects(app.call("save_note", { title: "bad", content: "claim", references: ["m10"] }), /MATERIAL_NOT_FOUND.*search_materials/);
  const note = await app.json("save_note", { title: "hypothesis", content: "uncertain" });
  assert.equal(note.material_id, "m1"); assert.equal(note.kind, "note");
  const revised = await app.json("save_note", { title: "revised hypothesis", content: "Need original data", references: ["m1"] });
  assert.equal(revised.material_id, "m2");
  assert.equal((await app.json("read_material", { material_id: "m1" })).lines[0].text, "uncertain");
  await assert.rejects(harness().call("read_material", { material_id: "m1" }), /MATERIAL_NOT_FOUND/);
  app.sessionManager.newSession();
  await assert.rejects(app.call("read_material", { material_id: "m1" }), /MATERIAL_NOT_FOUND/);
});

test("PDF 文字按物理页定位，原页图像可以核查表格和无文字页面", async () => {
  const pdf = new Uint8Array(await readFile(new URL("../fixtures/research.pdf", import.meta.url)));
  const app = harness({ send: async () => new Response(pdf, { headers: { "content-type": "application/pdf" } }) });
  const result = await app.json("read_source", { url: "https://source.example/report.pdf" });
  assert.equal(result.total_pages, 2);
  assert.ok(result.lines.some((line: { page: number; text: string }) => line.page === 1 && line.text.includes("Revenue")));
  assert.ok(result.warnings.some((warning: string) => warning.includes("2") && warning.includes("扫描")));
  const image = await app.call("view_pdf_page", { material_id: "m1", page: 1 });
  assert.equal(image.content[1]?.type, "image");
  if (image.content[1]?.type === "image") assert.ok(Buffer.from(image.content[1].data, "base64").length > 1000);
  await assert.rejects(app.call("view_pdf_page", { material_id: "m1", page: 3 }), /只有 2 页/);
});

test("未配置的搜索与计算、文本模型的图像工具不进入白名单", () => {
  const plain = createResearchTools().map(tool => tool.name);
  assert.deepEqual(plain, ["read_source", "search_materials", "read_material", "save_note"]);
  const configured = createResearchTools({ search: { provider: "searxng", baseUrl: "http://localhost:8080/" }, sandbox: { baseUrl: "http://localhost:8090", image: "test:1" } }, true).map(tool => tool.name);
  assert.equal(configured.length, 7);
  for (const tool of ["read", "write", "edit", "bash", "powershell", "grep", "find", "ls", "connection_probe"]) assert.ok(!configured.includes(tool));
  assert.equal(loadResearchConfig({}).search, undefined);
  assert.equal(loadResearchConfig({}).sandbox, undefined);
  assert.throws(() => loadResearchConfig({ RESEARCH_SEARCH_PROVIDER: "tavily" }), /配置无效/);
  assert.throws(() => loadResearchConfig({ OPENSANDBOX_BASE_URL: "http://localhost:8090" }), /配置无效/);
});

test("真实 Pi：TypeBox 拒绝错误参数；抛出异常进入工具错误消息并允许下一轮修正", async () => {
  const server = modelServer();
  server.toolCalls.push(
    { name: "save_note", args: { title: "Missing content" } },
    { name: "read_material", args: { material_id: "m1" } },
    { name: "save_note", args: { title: "Fixed", content: "Confirmed 120 units" } },
    { name: "read_material", args: { material_id: "m1" } },
  );
  const session = await createSession(selection(), { network: server.network });
  try {
    await session.prompt("Inspect and correct tool errors");
    const results = session.messages.filter(message => message.role === "toolResult");
    assert.deepEqual(results.map(message => message.isError), [true, true, false, false]);
    assert.match(JSON.stringify(results[0]?.content), /content/);
    assert.match(JSON.stringify(results[1]?.content), /MATERIAL_NOT_FOUND.*search_materials/);
    assert.match(JSON.stringify(results[3]?.content), /Confirmed 120 units/);
    assert.equal(session.settingsManager.getRetrySettings().enabled, true);
    const declared = (server.requests[0]!.body.tools as { function: { name: string } }[]).map(tool => tool.function.name);
    assert.deepEqual(declared.sort(), session.getActiveToolNames().sort());
    assert.ok(!declared.includes("read"));
    assert.equal(server.requests.length, 5);
  } finally { session.dispose(); }
});

test("真实 Pi：用户会话之间的材料不共享，默认主机工具不可调用", async () => {
  const a = modelServer();
  a.toolCalls.push({ name: "save_note", args: { title: "A only", content: "private-material-A" } });
  const first = await createSession(selection(), { network: a.network });
  const b = modelServer();
  b.toolCalls.push({ name: "read_material", args: { material_id: "m1" } }, { name: "read", args: { path: ".env" } });
  const selected = selection(); selected.connection.ownerId = "other-owner";
  const second = await createSession(selected, { network: b.network });
  try {
    await first.prompt("save"); await second.prompt("read");
    const results = second.messages.filter(message => message.role === "toolResult");
    assert.equal(results.length, 2); assert.ok(results.every(result => result.isError));
    assert.match(JSON.stringify(results[0]?.content), /MATERIAL_NOT_FOUND/);
    assert.doesNotMatch(JSON.stringify(b.requests), /private-material-A/);
  } finally { first.dispose(); second.dispose(); }
});

test("工具取消时抛出可读错误，不发送来源请求", async () => {
  const app = harness();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(app.call("read_source", { url: "https://source.example" }, controller.signal), /操作已取消/);
  assert.equal(app.requests(), 0);
});

test("材料检索跨显示分界仍定位到起始行和 PDF 页码，保留原始换行边界", () => {
  const store = new ResearchWorkspace();
  const source = store.add({ kind: "source", title: "report", text: "x".repeat(399) + "营收增长" });
  assert.equal(store.search("营收增长", undefined).matches[0]?.line, 1);
  store.add({ kind: "source", title: "report 2", text: "x".repeat(400) + "边界起点" });
  assert.equal(store.search("边界起点", undefined).matches[0]?.line, 2);
  const pages = [{ page: 1, text: "other" }, { page: 2, text: "x".repeat(399) + "Revenue" }];
  store.add({ kind: "source", title: "PDF", text: pages.map(page => page.text).join("\n"), pages });
  const pdf = store.search("revenue", undefined).matches[0];
  assert.equal(pdf?.line, 2); assert.equal(pdf?.page, 2);
  store.add({ kind: "source", title: "separate", text: "营业\n收入" });
  assert.equal(store.search("营业收入", undefined).total, 0);
  assert.doesNotMatch(JSON.stringify(store.read(source.id)), /continuation/);
});

test("外部元数据限长，原始正文仍完整保留", () => {
  const store = new ResearchWorkspace();
  const material = store.add({ kind: "source", title: "t".repeat(500), text: "完整正文", author: "a".repeat(5000), publishedAt: "d".repeat(5000) });
  assert.equal(material.title.length, 300); assert.equal(material.author?.length, 300); assert.equal(material.publishedAt?.length, 160);
  assert.equal(material.text, "完整正文");
});
