import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ApiError, readEvents, SessionProjection, type WebEvent } from "@consensus/web-client";
import { webFixture } from "../fixtures/web.js";
import { ownerA } from "../fixtures/model-server.js";

async function collect(events: AsyncIterable<WebEvent>) { const result: WebEvent[] = []; for await (const event of events) result.push(event); return result; }
const note = (title: string) => ({ name: "save_note", args: { title, content: "证据记录" } });
test("真实 HTTP + Pi：工具卡片、正文流、持久保存和幂等 POST", async () => {
  const fixture = await webFixture();
  try {
    const client = fixture.client(), session = await client.createSession({ selection: { mode: "auto" }, context: { purpose: "核对公开证据" } });
    fixture.server.toolCalls.push(note("保存结果"));
    const input = { sessionId: session.sessionId, requestId: randomUUID(), message: "开始研究" };
    const events = await collect(client.chat(input));
    assert.equal(events.filter(event => event.body.type === "done").length, 1);
    assert.equal(events.at(-1)?.body.type, "done");
    assert.ok(events.some(event => event.body.type === "tool.start"));
    assert.ok(events.some(event => event.body.type === "tool.end" && event.body.data.status === "completed"));
    assert.ok(events.some(event => event.body.type === "message.delta" && event.body.data.channel === "text"));
    const saved = await fixture.sessionStore.load({ ownerId: ownerA, sessionId: session.sessionId });
    assert.equal(saved?.run?.status, "completed"); assert.equal(saved?.workspace?.materials.length, 1);
    const calls = fixture.server.requests.length;
    await collect(client.chat(input)); assert.equal(fixture.server.requests.length, calls);
    await assert.rejects(collect(client.chat({ ...input, message: "changed" })), (error: unknown) => error instanceof ApiError && error.status === 409);
    const projection = new SessionProjection(); for (const event of events) projection.accept(event);
    assert.equal(projection.done?.status, "completed"); assert.ok(projection.messages.some(message => message.role === "assistant" && message.finished));
    assert.ok(!JSON.stringify(events).includes("test-key-a"));
    fixture.removeModel(); const resolves = fixture.resolves();
    assert.ok((await client.messages(session.sessionId)).length > 1);
    assert.equal((await client.materials(session.sessionId)).matches[0]?.title, "保存结果");
    await collect(client.events(session.sessionId)); assert.equal(fixture.resolves(), resolves);
  } finally { await fixture.close(); }
});

test("浏览器断开保留研究；并发请求被拒绝，审批后重新连接恢复结果", async () => {
  const fixture = await webFixture({ policy: () => ({ action: "approve", reason: "需要授权" }), approvalTimeoutMs: 10_000 });
  try {
    const client = fixture.client(), session = await client.createSession({ selection: { mode: "auto" } });
    fixture.server.toolCalls.push(note("等待批准"));
    const input = { sessionId: session.sessionId, requestId: randomUUID(), message: "执行工具" };
    const response = await fetch(fixture.address + "/api/v2/chat", { method: "POST", headers: { authorization: "Bearer a", "content-type": "application/json" }, body: JSON.stringify(input) });
    let approvalId = "";
    for await (const event of readEvents(response)) if (event.body.type === "approval" && event.body.data.status === "pending") { approvalId = event.body.data.id; break; }
    assert.ok(approvalId);
    assert.equal((await client.session(session.sessionId)).run?.status, "running");
    await assert.rejects(collect(client.chat({ ...input, requestId: randomUUID() })), (error: unknown) => error instanceof ApiError && error.status === 409);
    await assert.rejects(client.cancel(session.sessionId, randomUUID()), (error: unknown) => error instanceof ApiError && error.status === 409);
    await client.decide(session.sessionId, approvalId, true);
    const events = await collect(client.events(session.sessionId, input.requestId));
    assert.equal(events.at(-1)?.body.type, "done"); assert.equal((await client.session(session.sessionId)).run?.status, "completed");
    assert.equal((await client.materials(session.sessionId)).total, 1);
    assert.equal(fixture.server.requests.length, 2);
  } finally { await fixture.close(); }
});

test("取消与手动恢复沿用原运行预算", async () => {
  const fixture = await webFixture({ policy: () => ({ action: "approve", reason: "需要授权" }), approvalTimeoutMs: 10000 });
  try {
    const client = fixture.client(), session = await client.createSession({ selection: { mode: "auto" } });
    fixture.server.toolCalls.push(note("取消记录"));
    const requestId = randomUUID(), events: WebEvent[] = [];
    for await (const event of client.chat({ sessionId: session.sessionId, requestId, message: "保存" })) {
      events.push(event);
      if (event.body.type === "approval" && event.body.data.status === "pending") await client.cancel(session.sessionId, requestId, event.body.data.runId);
    }
    const ended = (await client.session(session.sessionId)).run!;
    assert.equal(ended.status, "cancelled"); assert.equal((await client.materials(session.sessionId)).total, 0);
    const resumed = await collect(client.resume(session.sessionId, { requestId: randomUUID(), runId: ended.id }));
    const result = resumed.at(-1)!.body;
    assert.ok(result.type === "done" && result.data.status === "completed");
    if (result.type === "done") { assert.equal(result.data.run?.id, ended.id); assert.ok(result.data.run!.used.modelRequests > ended.used.modelRequests); }
    assert.equal(events.filter(value => value.body.type === "done").length, 1);
  } finally { await fixture.close(); }
});

test("原生压缩通过 Web 保留历史，重复请求不再次压缩；检查点问题通过 notice 显示", async () => {
  const fixture = await webFixture();
  try {
    const client = fixture.client(), session = await client.createSession({ selection: { mode: "auto" } });
    await collect(client.chat({ sessionId: session.sessionId, requestId: randomUUID(), message: "history ".repeat(14000) }));
    await collect(client.chat({ sessionId: session.sessionId, requestId: randomUUID(), message: "recent ".repeat(17000) }));
    const requestId = randomUUID(), events = await collect(client.compact(session.sessionId, requestId));
    const done = events.at(-1)!.body; assert.ok(done.type === "done" && done.data.status === "completed", JSON.stringify(done));
    assert.ok(events.some(event => event.body.type === "compaction" && event.body.data.phase === "end"));
    const calls = fixture.server.requests.length;
    await collect(client.compact(session.sessionId, requestId)); assert.equal(fixture.server.requests.length, calls);
    assert.ok((await client.messages(session.sessionId)).some(message => message.blocks.some(block => block.text.includes("history "))));
    const checkpoint = fixture.sessionStore.checkpoint.bind(fixture.sessionStore);
    fixture.sessionStore.checkpoint = async () => { throw new Error("database write unavailable"); };
    const warned = await collect(client.chat({ sessionId: session.sessionId, requestId: randomUUID(), message: "new answer" }));
    assert.ok(warned.some(event => event.body.type === "notice" && event.body.data.name === "checkpoint" && event.body.data.message));
    assert.equal(warned.at(-1)?.body.type, "done"); fixture.sessionStore.checkpoint = checkpoint;
  } finally { await fixture.close(); }
});

test("认证、Origin、字段校验、偏好与材料下载按用户隔离", async () => {
  const fixture = await webFixture();
  try {
    const client = fixture.client(), session = await client.createSession({ selection: { mode: "auto" } });
    const response = await fixture.app.inject({ method: "GET", url: "/api/v2/models/presets" }); assert.equal(response.statusCode, 401);
    const denied = await fixture.app.inject({ method: "GET", url: "/api/v2/models/presets", headers: { authorization: "Bearer a", origin: "https://evil.example" } }); assert.equal(denied.statusCode, 403);
    const spoof = await fixture.app.inject({ method: "POST", url: "/api/v2/chat", headers: { authorization: "Bearer a" }, payload: { sessionId: session.sessionId, requestId: randomUUID(), message: "x", ownerId: ownerA } }); assert.equal(spoof.statusCode, 400);
    const malformed = await fixture.app.inject({ method: "POST", url: "/api/v2/chat", headers: { authorization: "Bearer a", "content-type": "application/json" }, payload: "{" }); assert.equal(malformed.statusCode, 400);
    await client.savePreferences({ language: "中文" }); assert.deepEqual(await fixture.client("b").preferences(), {});
    for (const access of [() => fixture.client("b").session(session.sessionId), () => fixture.client("b").materials(session.sessionId), () => fixture.client("b").download(session.sessionId, "m1")]) {
      await assert.rejects(access(), (error: unknown) => error instanceof ApiError && error.status === 404);
    }
    const handle = await fixture.research.open(fixture.selected, session.sessionId), workspace = handle.state.workspace(handle.scope);
    const calculation = workspace.beginCalculation("file-test", "计算", "print(1)", [], ["data.csv"]);
    calculation.calculation!.sandboxId = "private-sandbox"; calculation.calculation!.sandboxService = "http://private-sandbox";
    const file = await workspace.addArtifact(calculation.id, "data.csv", Buffer.from("col\n1"));
    calculation.calculation!.files[0] = { name: "data.csv", status: "saved", material_id: file.id };
    calculation.calculation!.execution = "succeeded"; calculation.calculation!.cleanup = "delete_accepted"; workspace.finishCalculation(calculation.id);
    await workspace.persist(); await handle.close();
    assert.equal(await (await client.download(session.sessionId, file.id)).text(), "col\n1");
    assert.ok(!JSON.stringify(await client.material(session.sessionId, calculation.id)).includes("private-sandbox"));
    assert.ok(!JSON.stringify(await client.materials(session.sessionId)).includes("private-sandbox"));
  } finally { await fixture.close(); }
});

test("运行失败发送 error 与唯一 done；模型绑定变更阻止继续执行", async () => {
  const fixture = await webFixture();
  try {
    const client = fixture.client(), session = await client.createSession({ selection: { mode: "auto" } });
    fixture.server.state.streamError = true;
    const events = await collect(client.chat({ sessionId: session.sessionId, requestId: randomUUID(), message: "request" }));
    assert.ok(events.some(event => event.body.type === "error"));
    const last = events.at(-1)!.body; assert.ok(last.type === "done" && last.data.status === "failed");
    assert.ok(!JSON.stringify(events).includes("test-key-a"));
    fixture.selected.connection.modelId = "changed";
    await assert.rejects(collect(client.chat({ sessionId: session.sessionId, requestId: randomUUID(), message: "request" })), (error: unknown) => error instanceof ApiError && error.body.code === "MODEL_BINDING_CHANGED");
  } finally { await fixture.close(); }
});


test("材料全文接口保留提取正文和换行，计算文件不截断，跨账户拒绝访问", async () => {
  const fixture = await webFixture();
  try {
    const client = fixture.client(), session = await client.createSession({ selection: { mode: "auto" } });
    const handle = await fixture.research.open(fixture.selected, session.sessionId), workspace = handle.state.workspace(handle.scope);
    const text = "公开资料".repeat(150) + "\n第二段\n";
    const source = await workspace.addFile({ kind: "source", title: "来源", text, mediaType: "text/html" },
      { name: "source.html", mediaType: "text/html", bytes: Buffer.from("<html>原始网页</html>") }, 10000);
    const calculation = workspace.beginCalculation("full-text", "计算", "print(1)", [], ["data.csv"]);
    const full = "行号,结果\n" + "1,中文资料\n".repeat(3000);
    const file = await workspace.addArtifact(calculation.id, "data.csv", Buffer.from(full));
    await workspace.persist(); await handle.close();
    assert.equal(await client.materialText(session.sessionId, source.id), text);
    assert.equal(await client.materialText(session.sessionId, file.id), full);
    assert.notEqual(await (await client.download(session.sessionId, source.id)).text(), text);
    await assert.rejects(fixture.client("b").materialText(session.sessionId, source.id), (error: unknown) => error instanceof ApiError && error.status === 404);
    const cors = await fixture.app.inject({ method: "OPTIONS", url: "/api/v2/models/connections/" + randomUUID() + "/enabled", headers: {
      origin: "https://web.example", "access-control-request-method": "PATCH", "access-control-request-headers": "content-type,authorization",
    } });
    assert.ok(cors.headers["access-control-allow-methods"]?.includes("PATCH"));
  } finally { await fixture.close(); }
});
