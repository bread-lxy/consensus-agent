import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { SessionProjection, type DiscussionReply, type PendingDiscussion, type WebEvent } from "@consensus/web-client";
import { ownerA } from "../fixtures/model-server.js";
import { webFixture } from "../fixtures/web.js";

const plan = { title: "应用与能力", objective: "评估真实应用", scope: "近一年", constraints: [], deliverables: ["核查报告"],
  steps: [{ id: "s", title: "数据", description: "比较原始数据" }] };
const proposal = (kind: "scope" | "focus") => ({ name: "present_discussion", args: { kind, summary: "比较不同来源",
  options: ["a","b"].map((id, i) => ({ id, label: i ? "应用" : "能力", description: "核实依据", recommended: !i, evidenceIds: [] })),
  ...(kind === "scope" ? { plan } : {}) } });
const start = { question: "研究 Agent", mode: "interactive" as const, title: "Agent", selection: { mode: "auto" as const } };
async function collect(events: AsyncIterable<WebEvent>) {
  const projection = new SessionProjection();
  for await (const event of events) projection.accept(event);
  return projection;
}
function answer(pending: PendingDiscussion, patch: Partial<DiscussionReply> = {}): DiscussionReply {
  return { id: pending.id, version: pending.version, action: "confirm", selected: ["a"], ...patch };
}
test("两次讨论分别等待、支持计划修改与多选，恢复及重试不重复执行，验证后保存正式报告", async () => {
  const app = await webFixture({}, { runOptions: () => ({ hardLimits: { modelRequests: 10 } }) });
  const client = app.client();
  try {
    app.server.toolCalls.push(proposal("scope"));
    const { sessionId } = await client.startResearch({ ...start, requestId: randomUUID() });
    const view = await collect(client.events(sessionId));
    assert.equal(view.done?.status, "completed", JSON.stringify(view.done?.error));
    const pending = view.discussion?.pending!;
    assert.equal(pending?.kind, "scope"); assert.deepEqual(pending.plan, plan);
    assert.equal(app.server.requests.length, 1);
    assert.deepEqual((await collect(client.events(sessionId))).discussion?.pending, pending);
    const chat = (discussion?: DiscussionReply) => ({ sessionId, requestId: randomUUID(), message: "回复", discussion });
    await assert.rejects(collect(client.chat(chat())), /讨论/);
    await assert.rejects(collect(client.chat(chat(answer(pending, {selected:["other"]})))), /有效/);
    await assert.rejects(collect(app.client("b").chat(chat(answer(pending)))), /会话/);
    assert.equal(app.server.requests.length, 1);
    app.server.toolCalls.push(proposal("scope"));
    const revision = await collect(client.chat(chat(answer(pending, { action:"revise", comment:"请调整研究范围" }))));
    const updated = revision.discussion?.pending!;
    assert.notEqual(updated.id, pending.id);
    assert.equal(updated.kind,"scope");
    await assert.rejects(collect(client.chat(chat(answer(pending)))), /更新/);
    app.server.toolCalls.push(proposal("focus"));
    const request = chat(answer(updated, { plan: { ...plan, scope: "最近六个月" } }));
    const focus = await collect(client.chat(request));
    assert.equal(focus.discussion?.pending?.kind, "focus");
    assert.match(JSON.stringify(app.server.requests.at(-1)?.body), /最近六个月/);
    assert.equal(focus.run?.used.modelRequests, 3);
    assert.deepEqual((await collect(client.chat(request))).discussion, focus.discussion);
    assert.equal(app.server.requests.length, 3);
    app.server.toolCalls.push({ name: "save_report", args: { title: "调查结果", content: "# 结论\n有待验证" } });
    app.server.state.answer = "报告已完成。";
    const last = await collect(client.chat(chat(answer(focus.discussion!.pending!, {selected:["a","b"],comment:"核查数据"}))));
    assert.equal(last.discussion?.phase, "complete", JSON.stringify(last.done)); assert.equal(last.run?.used.modelRequests, 5);
    assert.match(JSON.stringify(app.server.requests.at(-1)?.body), /核查数据/);
    assert.equal((await client.results(sessionId)).documents.filter(item=>item.role==="report").length, 1);
    const extra = await collect(client.chat(chat()));
    assert.equal(extra.run?.used.modelRequests, 1); assert.equal(extra.discussion?.pending, undefined);
  } finally { await app.close(); }
});

test("讨论恢复时保留待确认内容，未勾选的计划不写入决定，最后一次请求保存报告即可结束", async () => {
  const app = await webFixture({}, { runOptions: () => ({ hardLimits: { modelRequests: 4 } }) });
  const client = app.client();
  try {
    app.server.toolCalls.push(proposal("scope"), proposal("scope"), proposal("focus"),
      { name: "save_report", args: { title: "调查结果", content: "报告正文" } });
    // 模拟数据库在讨论工具成功后、写入请求终态之前停止服务。
    const update = app.webStore.update.bind(app.webStore);
    let pendingCheckpoint = false;
    app.webStore.update = async request => {
      if (request.status === "completed") {
        const saved = await app.webStore.discussion(request);
        pendingCheckpoint = !!saved?.pending && saved.pending.id === request.discussion?.pending?.id;
      }
      return update(request);
    };
    const { sessionId } = await client.startResearch({ ...start, requestId: randomUUID() });
    const first = await collect(client.events(sessionId));
    assert.ok(pendingCheckpoint);
    app.webStore.update = update;
    const scope = {ownerId:ownerA, sessionId};
    const record = [...app.webStore.requests.values()][0]!;
    const previous = first.discussion!;
    const checkpoint = { ...previous, version: previous.version - 1 };
    app.webStore.discussions.set(app.webStore.key(scope), checkpoint);
    record.discussion = { phase:"survey", version:checkpoint.version };
    record.status = "interrupted";
    const restored = await collect(client.events(sessionId));
    assert.deepEqual(restored.discussion?.pending, previous.pending);
    const respond = (pending: PendingDiscussion, patch: Partial<DiscussionReply> = {}) => collect(client.chat({
      sessionId, requestId: randomUUID(), message:"回复", discussion: answer(pending, patch) }));
    const revision = await respond(restored.discussion!.pending!, { action:"revise" });
    assert.equal(revision.discussion?.pending?.kind, "scope");
    const focus = await respond(revision.discussion!.pending!);
    assert.doesNotMatch(focus.discussion!.scope!, /评估真实应用/);
    assert.ok(focus.discussion!.elapsedMs! >= first.discussion!.elapsedMs!);
    const last = await respond(focus.discussion!.pending!);
    assert.equal(last.discussion?.phase, "complete", JSON.stringify(last.done));
    assert.equal(last.run?.used.modelRequests, 4);
    assert.equal(app.server.requests.length, 4);
    assert.equal(last.done?.status, "completed");
  } finally { await app.close(); }
});

test("重新启动后按已保存的操作恢复累计搜索次数", async () => {
  let searches = 0;
  const app = await webFixture({ research: { search: { provider: "tavily", apiKey: "mock-search" } },
    researchDependencies: { network: { serviceFetch: async () => { searches++; return Response.json({ results: [] }); } } } });
  try {
    const client = app.client(), search = {name:"search_web",args:{query:"真实能力"}};
    app.server.toolCalls.push(search, proposal("scope"), search, proposal("focus"));
    const { sessionId } = await client.startResearch({ ...start, requestId: randomUUID(), searchLimit:1 });
    const first = await collect(client.events(sessionId));
    const key = app.webStore.key({ownerId:ownerA,sessionId});
    app.webStore.discussions.get(key)!.searches = 0;
    const second = await collect(client.chat({sessionId,requestId:randomUUID(),message:"确认",discussion:answer(first.discussion!.pending!)}));
    assert.equal(second.discussion?.pending?.kind,"focus", JSON.stringify(second.done));
    assert.equal(second.discussion?.searches, 1);
    assert.equal(searches, 1);
  } finally { await app.close(); }
});

test("同批后续工具不会越过讨论暂停，讨论失败时仅纠正一次，普通对话保持原行为", async () => {
  const app = await webFixture();
  try {
    const client = app.client();
    app.server.toolBatches.push([proposal("scope"), { name: "save_note", args: { title: "不允许", content: "不得保存" } }]);
    const { sessionId } = await client.startResearch({ ...start, requestId: randomUUID() });
    const first = await collect(client.events(sessionId));
    assert.equal(first.discussion?.pending?.kind, "scope", JSON.stringify(first.done));
    assert.equal((await client.results(sessionId)).materials.length, 0);
    assert.equal(app.server.requests.length, 1);
    const failed = await client.startResearch({ ...start, requestId: randomUUID() });
    const missing = await collect(client.events(failed.sessionId));
    assert.equal(missing.done?.status,"failed"); assert.match(missing.done?.error?.message ?? "",/讨论/);
    assert.equal(app.server.requests.length,3);
    const plain = await client.startResearch({ ...start, requestId: randomUUID(), mode: "autonomous" });
    assert.equal((await collect(client.events(plain.sessionId))).done?.status,"completed");
    assert.equal(app.server.requests.length,4);
  } finally { await app.close(); }
});

test("初步阶段并行搜索最多两次，确认按现有证据成稿后不能继续搜索", async () => {
  let searches = 0;
  const app = await webFixture({ research: { search: { provider: "tavily", apiKey: "mock-search" } },
    researchDependencies: { network: { serviceFetch: async () => {
      searches++; return Response.json({ results: [{title:"来源",url:"https://example.org",content:"摘要"}] });
    } } } });
  try {
    const client = app.client();
    const search = (n: number) => ({name:"search_web",args:{query:"研究方向 "+n}});
    app.server.toolBatches.push([search(1),search(2),search(3)]);
    app.server.toolCalls.push(proposal("scope"), proposal("focus"));
    const { sessionId } = await client.startResearch({ ...start, requestId: randomUUID() });
    const first = await collect(client.events(sessionId));
    assert.equal(searches,2, JSON.stringify(first.done));
    const second = await collect(client.chat({ sessionId, requestId: randomUUID(), message:"确认", discussion:answer(first.discussion!.pending!) }));
    app.server.toolCalls.push(search(4),{name:"save_report",args:{title:"报告",content:"数据有限。"}});
    const done = await collect(client.chat({sessionId,requestId:randomUUID(),message:"完成",discussion:answer(second.discussion!.pending!,{action:"finish",selected:[]})}));
    assert.equal(searches,2);
    assert.equal(done.discussion?.phase,"complete", JSON.stringify(done.done));
  } finally { await app.close(); }
});
