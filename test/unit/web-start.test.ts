import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { ApiError, SessionProjection, type StartResearchInput } from "@consensus/web-client";
import { webFixture } from "../fixtures/web.js";
import { modelServer, ownerA, selection } from "../fixtures/model-server.js";
import { generateTitle, WebTitles } from "../../src/web/titles.js";

const input = (): StartResearchInput => ({ requestId: randomUUID(), selection: { mode: "auto" }, question: "研究一下 agent 的最新动态和发展", context: { informationCutoff: "2026-12-12", purpose: "核对证据" } });

test("新建研究直接提交首条问题，接收真实 Pi 回答、工具与自动标题；并发和断线重试只运行一次", async () => {
  const fixture = await webFixture();
  try {
    fixture.server.toolCalls.push({ name: "save_note", args: { title: "证据", content: "可核对的研究记录" } });
    const request = input(), client = fixture.client();
    const [created, repeated] = await Promise.all([client.startResearch(request), client.startResearch(request)]);
    assert.deepEqual(created, repeated); assert.equal(fixture.webStore.bindings.size, 1);
    const projection = new SessionProjection();
    for await (const event of client.events(created.sessionId)) projection.accept(event);
    assert.equal(projection.done?.status, "completed");
    assert.ok(projection.messages.some(message => message.role === "user" && message.blocks.some(block => block.text === request.question)));
    assert.ok(projection.messages.some(message => message.role === "assistant" && message.finished));
    assert.equal((await client.materials(created.sessionId)).total, 1);
    const scope = { ownerId: ownerA, sessionId: created.sessionId };
    const stored = await fixture.sessionStore.load(scope);
    assert.equal(stored?.researchContext.informationCutoff, request.context?.informationCutoff);
    for (let count = 0; count < 200 && await fixture.webStore.pendingTitle(scope); count++) await setTimeout(10);
    assert.equal(fixture.webStore.titles.get(fixture.webStore.key(scope))?.title, fixture.server.state.title);
    const calls = fixture.server.requests.length;
    assert.deepEqual(await client.startResearch(request), created);
    assert.equal(fixture.server.requests.length, calls);
    await assert.rejects(client.startResearch({ ...request, question: "不同问题" }), (error: unknown) => error instanceof ApiError && error.status === 409);
    await assert.rejects(fixture.client("b").events(created.sessionId).next(), (error: unknown) => error instanceof ApiError && error.status === 404);
  } finally { await fixture.close(); }
});

test("手动名称不调用标题模型，标题失败不影响研究完成", async () => {
  for (const manual of [true, false]) {
    const fixture = await webFixture();
    try {
      fixture.server.state.titleError = true;
      const request = { ...input(), ...(manual ? { title: "用户指定名称" } : {}) }, created = await fixture.client().startResearch(request);
      for await (const _event of fixture.client().events(created.sessionId)) { /* 等待已有运行 */ }
      const scope = { ownerId: ownerA, sessionId: created.sessionId };
      for (let count = 0; count < 200 && await fixture.webStore.pendingTitle(scope); count++) await setTimeout(10);
      const title = fixture.webStore.titles.get(fixture.webStore.key(scope));
      assert.equal(title?.status, manual ? "ready" : "failed");
      assert.equal(title?.title, manual ? "用户指定名称" : request.question);
      assert.equal((await fixture.client().session(created.sessionId)).run?.status, "completed");
      assert.equal(fixture.server.requests.length, manual ? 1 : 2);
    } finally { await fixture.close(); }
  }
});

test("标题使用 Pi 和受保护网络，兼容三种协议且不提供工具", async () => {
  for (const api of ["openai-completions", "anthropic-messages", "openai-responses"] as const) {
    const server = modelServer(), selected = selection(api); let charged = 0;
    selected.beforeRequest = async () => { charged++; };
    assert.equal(await generateTitle(selected, "研究问题", AbortSignal.timeout(5000), server.network), server.state.title);
    assert.equal(charged, 1); assert.equal(server.requests.length, 1);
    assert.equal(server.requests[0]!.body.tools?.length ?? 0, 0);
    assert.ok(!JSON.stringify(server.requests[0]!.body).includes("search_web"));
  }
});

test("未配置模型时明确返回错误；体验模型同样生成标题并扣除请求额度；待生成标题可以在重连后恢复", async () => {
  const fixture = await webFixture();
  try {
    fixture.removeModel();
    await assert.rejects(fixture.client().startResearch(input()), (error: unknown) => error instanceof ApiError && error.body.code === "MODEL_NOT_FOUND");
    assert.equal(fixture.webStore.bindings.size, 0);
    const scope = { ownerId: ownerA, sessionId: randomUUID() };
    fixture.webStore.titles.set(fixture.webStore.key(scope), { title: "暂定名称", question: "体验模型问题", status: "pending", manual: false });
    let charged = 0;
    const titles = new WebTitles(fixture.webStore, async () => ({ ...selection(), source: "trial", beforeRequest: async () => { charged++; } }), fixture.server.network);
    titles.schedule(scope);
    for (let count = 0; count < 100 && await fixture.webStore.pendingTitle(scope); count++) await setTimeout(10);
    await titles.close();
    assert.equal(fixture.webStore.titles.get(fixture.webStore.key(scope))?.title, fixture.server.state.title);
    assert.equal(charged, 1);
    assert.equal(fixture.server.requests.length, 1);
  } finally { await fixture.close(); }
});

test("体验模型标题遵守额度限制，失败不产生额外模型请求", async () => {
  const fixture = await webFixture();
  const scope = { ownerId: ownerA, sessionId: randomUUID() };
  fixture.webStore.titles.set(fixture.webStore.key(scope), { title: "问题摘要", question: "研究问题", status: "pending", manual: false });
  const titles = new WebTitles(fixture.webStore, async () => ({ ...selection(), source: "trial", beforeRequest: async () => { throw new Error("trial quota exhausted"); } }), fixture.server.network);
  try {
    titles.schedule(scope);
    for (let count = 0; count < 100 && await fixture.webStore.pendingTitle(scope); count++) await setTimeout(10);
    assert.equal(fixture.webStore.titles.get(fixture.webStore.key(scope))?.status, "failed");
    assert.equal(fixture.server.requests.length, 0);
  } finally { await titles.close(); await fixture.close(); }
});

test("标题兼容模型返回的 JSON 代码块", async () => {
  const server = modelServer(); server.state.titleFenced = true;
  assert.equal(await generateTitle(selection(), "研究问题", AbortSignal.timeout(5000), server.network), server.state.title);
});
