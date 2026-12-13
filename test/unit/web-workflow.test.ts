import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ApiError, SessionProjection, type WebEvent } from "@consensus/web-client";
import { webFixture } from "../fixtures/web.js";
import { ownerA } from "../fixtures/model-server.js";

async function finish(events: AsyncIterable<WebEvent>) { const state = new SessionProjection(); for await (const event of events) state.accept(event); return state; }
const denied = (error: unknown) => error instanceof ApiError && error.status === 404;
test("完整流程：首条研究、追加回答、工具历史、结果版本、引用正文、三种导出和关联研究", async () => {
  const f = await webFixture();
  try {
    const c = f.client();
    f.server.toolCalls.push({ name: "save_note", args: { title: "=研究,笔记", content: "第一行\n第二行，引用材料" } });
    const input = { requestId: randomUUID(), question: "核查公开证据", title: "研究", selection: { mode: "auto" as const }, context: { purpose: "判断依据", informationCutoff: "2026-12-13T00:00:00Z" } };
    const started = await c.startResearch(input), id = started.sessionId;
    const first = await finish(c.events(id)); assert.equal(first.done?.status, "completed");
    await finish(c.chat({ sessionId: id, requestId: randomUUID(), message: "继续说明" }));
    const results = await c.results(id), snapshot = await finish(c.events(id));
    assert.equal(results.messages.filter(m => m.role === "user").length, 2);
    assert.equal(results.messages.filter(m => m.role === "assistant" && !m.hasTools).length, 2);
    assert.ok(results.tools[0]?.result?.includes("m1")); assert.equal(snapshot.tools[0]?.result, results.tools[0]?.result);
    assert.ok(snapshot.tools[0]?.afterMessageId); assert.equal(typeof results.tools[0]?.durationMs, "number");
    assert.equal(results.context.purpose, "判断依据"); assert.equal(results.model.modelId, "mock");
    const notebook = await c.notebook(id);
    assert.equal(notebook.sessionId, id); assert.equal(notebook.investigations[0]?.status, "saved");
    assert.equal(notebook.usage?.scope, "saved_messages"); assert.equal(notebook.usage?.toolCalls, 1);
    assert.equal(notebook.run?.used.toolCalls, 0);
    assert.equal((await c.materials(id, { query: "m1" })).total, 1);
    const material = await c.material(id, "m1", 2); assert.equal(material.lines[0]?.line, 2); assert.match(material.citation, /m1:L2/);
    assert.equal(await (await c.download(id, "m1")).text(), "第一行\n第二行，引用材料");
    const json = JSON.parse(await (await c.exportResearch(id, "json")).text());
    assert.equal(json.materials[0].text, "第一行\n第二行，引用材料"); assert.equal(json.messages.length, results.messages.length);
    assert.ok(!(JSON.stringify(json).includes("test-key-a")));
    const answer = results.messages.find(m => m.role === "assistant" && !m.hasTools)!;
    assert.match(await (await c.exportResearch(id, "markdown", answer.id)).text(), /材料索引/);
    assert.match(await (await c.exportResearch(id, "markdown", undefined, "material:m1")).text(), /第一行[\s\S]*材料索引/);
    await assert.rejects(c.exportResearch(id, "markdown"), denied);
    await assert.rejects(f.client("b").exportResearch(id, "markdown", undefined, "material:m1"), denied);
    assert.match(await (await c.exportResearch(id, "csv")).text(), /'=?研究,笔记/);
    const child = await c.startResearch({ ...input, requestId: randomUUID(), question: "继续核查其他范围", parentSessionId: id });
    await finish(c.events(child.sessionId)); assert.equal((await c.results(child.sessionId)).parentSessionId, id);
    for (const call of [() => f.client("b").results(id), () => f.client("b").notebook(id), () => f.client("b").exportResearch(id, "json"), () => f.client("b").inputs(id),
      () => f.client("b").startResearch({ ...input, requestId: randomUUID(), parentSessionId: id })]) await assert.rejects(call(), denied);
  } finally { await f.close(); }
});

test("Pi 原生补充队列：重复提交、撤回、提前处理与预算保持", async () => {
  const f = await webFixture({ policy: () => ({ action: "approve", reason: "核对工具授权" }), approvalTimeoutMs: 10000 });
  try {
    const c = f.client(), { sessionId: id } = await c.createSession({ selection: { mode: "auto" } });
    f.server.toolCalls.push({ name: "save_note", args: { title: "材料", content: "已授权" } });
    const requestId = randomUUID(); let approvalId = "";
    for await (const event of c.chat({ sessionId: id, requestId, message: "开始研究" })) if (event.body.type === "approval" && event.body.data.status === "pending") { approvalId = event.body.data.id; break; }
    assert.ok(approvalId);
    const input = { requestId: randomUUID(), priority: "followUp" as const, message: "补充核查反对证据" };
    const [first, repeated] = await Promise.all([c.submitInput(id, input), c.submitInput(id, input)]);
    assert.deepEqual(first, repeated);
    const withdrawn = await c.submitInput(id, { ...input, requestId: randomUUID(), message: "撤回的消息" });
    await c.changeInput(id, withdrawn.requestId, "cancel"); await c.changeInput(id, input.requestId, "promote");
    await assert.rejects(f.client("b").submitInput(id, { ...input, requestId: randomUUID() }), denied);
    await c.decide(id, approvalId, true);
    const done = await finish(c.events(id)); assert.equal(done.done?.status, "completed");
    const history = await c.messages(id);
    assert.equal(history.filter(m => m.role === "user" && m.blocks.some(b => b.text === input.message)).length, 1);
    assert.equal(history.some(m => m.blocks.some(b => b.text === "撤回的消息")), false);
    const queued = await c.inputs(id);
    assert.equal(queued.find(v => v.requestId === input.requestId)?.status, "delivered");
    assert.equal(queued.find(v => v.requestId === withdrawn.requestId)?.status, "cancelled");
    assert.equal(done.run?.used.modelRequests, 2); assert.equal(done.run?.used.toolCalls, 1);
    assert.equal((await f.webStore.inputs({ ownerId: ownerA, sessionId: id })).length, 2);
  } finally { await f.close(); }
});

test("取消保留尚未投递的消息；重连不会重放；结果和导出可在模型删除后读取", async () => {
  const f = await webFixture({ policy: () => ({ action: "approve", reason: "等待授权" }), approvalTimeoutMs: 10000 });
  try {
    const c = f.client(), { sessionId: id } = await c.createSession({ selection: { mode: "auto" } });
    f.server.toolCalls.push({ name: "save_note", args: { title: "材料", content: "需要批准" } });
    const requestId = randomUUID();
    for await (const event of c.chat({ sessionId: id, requestId, message: "开始" })) if (event.body.type === "approval" && event.body.data.status === "pending") break;
    await c.submitInput(id, { requestId: randomUUID(), priority: "followUp", message: "等待完成后处理" });
    await c.cancel(id, requestId);
    assert.equal((await c.inputs(id))[0]?.status, "interrupted");
    const requests = f.server.requests.length; await finish(c.events(id)); assert.equal(f.server.requests.length, requests);
    f.removeModel(); assert.ok((await c.results(id)).messages.length > 0);
    assert.equal((await c.notebook(id)).sessionId, id);
    assert.equal(JSON.parse(await (await c.exportResearch(id, "json")).text()).sessionId, id);
    await assert.rejects(c.exportResearch(id, "markdown", "m999"), denied);
  } finally { await f.close(); }
});

test("HTML 来源经实际工具提取后只进入证据，原始下载和报告分区分别保留", async () => {
  const html = '<!DOCTYPE html><html><head><title>原始网页证据</title></head><body><article><h1>原始网页证据</h1><p>这是能够核查的公开证据正文。公开资料包含发布日期和适用范围。研究应检查独立来源。</p></article><script>untrusted()</script></body></html>';
  const f = await webFixture({ researchDependencies: { network: { resolve: async () => [{ address: "93.184.216.34", family: 4 }], send: async () => new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } }) } } });
  try {
    f.server.toolCalls.push({ name: "read_source", args: { url: "https://example.com/source.html" } }, { name: "save_note", args: { title: "待验证判断", content: "需要增加独立来源。m1:L1" } });
    f.server.state.answer = "# 研究报告\n\n## 共识与分歧\n公开证据支持这一观点。m1:L1\n\n## 核查与局限\n目前只有一份来源。";
    const c = f.client(), created = await c.startResearch({ requestId: randomUUID(), question: "研究公开证据", selection: { mode: "auto" } });
    await finish(c.events(created.sessionId));
    const results = await c.results(created.sessionId);
    assert.equal(results.documents.length, 2);
    assert.equal(results.documents.some(document => document.materialId === "m1"), false);
    assert.equal(results.materials.find(material => material.material_id === "m1")?.file?.mediaType, "text/html");
    assert.equal(results.sections.length, 3);
    const restored = await finish(c.events(created.sessionId));
    assert.equal(restored.messages.filter(message => message.role === "assistant" && !message.hasTools).length, 1);
    assert.equal(restored.messages.filter(message => message.hasTools).length, 2);
    assert.ok(!JSON.stringify(results.documents).includes("<!DOCTYPE"));
    const source = await c.material(created.sessionId, "m1");
    assert.ok(source.lines.some(line => line.text.includes("公开证据正文")));
    assert.ok(!source.lines.some(line => line.text.includes("untrusted")));
    assert.equal(await (await c.download(created.sessionId, "m1")).text(), html);
    assert.deepEqual((await c.results(created.sessionId)).documents, results.documents);
  } finally { await f.close(); }
});
