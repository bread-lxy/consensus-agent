import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { SessionProjection, WebEventSchema, type WebEvent } from "@consensus/web-client";
import { historyTools, redactor, RunStream } from "../../src/web/events.js";
const assistant = (): AssistantMessage => ({ role: "assistant", content: [], api: "openai-completions", provider: "test", model: "mock", stopReason: "toolUse", timestamp: 1,
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
function preview(stream: RunStream, content: string, id = "report-call", name = "save_report", extra = {}) {
  const partial = assistant(); partial.content = [{ type: "toolCall", id, name, arguments: { title: "研究报告", content, ...extra } }];
  stream.observe({ type: "pi", event: { type: "message_update", message: partial,
    assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: "unparsed JSON is ignored", partial } } });
  return partial;
}
function snapshot(stream: RunStream) { const feed = stream.subscribe(() => assert.fail("overflow")); const events = [...feed.snapshot]; feed.close(); return events; }
const project = (events: WebEvent[]) => { const state = new SessionProjection(); for (const event of events) state.accept(WebEventSchema.parse(event)); return state; };

test("模型只调用讨论工具时摘要逐步显示，提交前不公开选项和计划，提交后清除草稿", async () => {
  const stream = new RunStream(randomUUID(), randomUUID(), redactor(["secret-key"]));
  const feed = stream.subscribe(() => assert.fail("overflow"));
  const send = (summary: string) => preview(stream, "非摘要内容", "discussion", "present_discussion",
    { summary, options: [{ label: "尚未核实的选项" }], plan: { title: "未确认计划" } });
  send("已找到");
  assert.equal(project(snapshot(stream)).tools[0]?.preview?.content, "已找到");
  send("已找到两份材料secret-");
  send("已找到两份材料secret-key");
  const mid = project(snapshot(stream)).tools[0]!;
  assert.equal(mid.progress?.phase,"discussing");
  assert.equal(mid.preview?.content, "已找到两份材料[redacted]");
  stream.observe({ type:"pi", event:{ type:"tool_execution_end", toolCallId:"discussion", toolName:"present_discussion",
    result: { content:[{type:"text",text:"已找到两份材料"}], details:{} }, isError:false } });
  stream.finish("completed",null);
  const events = [...feed.snapshot];
  for await (const event of feed.queue) events.push(event);
  assert.deepEqual(events.flatMap(({body}) => body.type === "tool.progress" ? [body.data.previewDelta?.delta] : []), ["已找到","两份材料","[redacted]"]);
  assert.doesNotMatch(JSON.stringify(events), /secret-|非摘要内容|尚未核实的选项|未确认计划/);
  assert.equal(project(events).tools[0]?.preview, null);
});

test("工具摘要来自实际输入和完整结果，历史与实时一致且私有字段不公开", async () => {
  const stream = new RunStream(randomUUID(), randomUUID(), redactor(["secret-key"])); const feed = stream.subscribe(() => assert.fail("overflow"));
  const args = { query: "agent secret-key", provider: "tavily", headers: { Authorization: "private-header" }, apiKey: "private-key" };
  stream.observe({ type: "pi", event: { type: "tool_execution_start", toolCallId: "search", toolName: "search_web", args } });
  const payload = { material_id: "m1", query: "agent", results: [{ title: "真实来源", url: "https://example.com/source", snippet: "摘要 secret-key" }, { title: "无效链接", url: "javascript:alert(1)" }], warnings: ["日期尚未核实"], unused: "x".repeat(20000) };
  const result = { content: [{ type: "text" as const, text: JSON.stringify(payload) }], details: { apiKey: "private-key" } };
  stream.observe({ type: "pi", event: { type: "tool_execution_end", toolCallId: "search", toolName: "search_web", result, isError: false } }); stream.finish("completed", null);
  const events = [...feed.snapshot]; for await (const event of feed.queue) events.push(event);
  const state = project(events), tool = state.tools[0]!;
  assert.equal(tool.input?.query, "agent [redacted]"); assert.equal(tool.summary?.materialId, "m1"); assert.equal(tool.summary?.items?.[0]?.title, "真实来源"); assert.equal(tool.summary?.items?.[0]?.snippet, "摘要 [redacted]");
  assert.equal(tool.summary?.items?.[1]?.url, undefined); assert.equal(tool.truncated, true);
  assert.doesNotMatch(JSON.stringify(events), /private-header|private-key|secret-key/);
  const message = assistant(); message.content = [{ type: "toolCall", id: "search", name: "search_web", arguments: args }];
  const restored = historyTools([message, { role: "toolResult", toolCallId: "search", toolName: "search_web", ...result }], [], redactor(["secret-key"]));
  assert.deepEqual(restored[0]?.input, tool.input); assert.deepEqual(restored[0]?.summary, tool.summary);
});

test("报告预览只使用 SDK 已解析参数，增量有界且快照恢复正文", async () => {
  const stream = new RunStream(randomUUID(), randomUUID(), redactor(["secret-key"])); const feed = stream.subscribe(() => assert.fail("overflow"));
  stream.observe({ type: "pi", event: { type: "message_start", message: assistant() } });
  for (let size = 100; size <= 20000; size += 100) preview(stream, "正".repeat(size));
  const recovered = project(snapshot(stream)); assert.equal(recovered.tools[0]?.preview?.content.length, 20000);
  const full = recovered.tools[0]!.preview!.content;
  stream.observe({ type: "pi", event: { type: "tool_execution_start", toolCallId: "report-call", toolName: "save_report", args: { title: "研究报告", content: full } } });
  assert.equal(project(snapshot(stream)).tools[0]?.preview?.content, full);
  stream.observe({ type: "pi", event: { type: "tool_execution_end", toolCallId: "report-call", toolName: "save_report", result: { content: [{ type: "text", text: JSON.stringify({ material_id: "m2", title: "研究报告", kind: "note" }) }], details: {} }, isError: false } });
  stream.finish("completed", null); const events = [...feed.snapshot]; for await (const event of feed.queue) events.push(event);
  const updates = events.filter(event => event.body.type === "tool.progress" && event.body.data.previewDelta);
  assert.ok(updates.length > 1); assert.ok(Buffer.byteLength(JSON.stringify(updates)) < 220000, "must not enqueue cumulative full drafts");
  assert.equal(project(events).tools[0]?.preview, null); assert.equal(project(events).tools[0]?.summary?.materialId, "m2");
});

test("正文替换、错误、重试和取消清理未保存的预览", () => {
  const stream = new RunStream(randomUUID(), randomUUID()); stream.observe({ type: "pi", event: { type: "message_start", message: assistant() } });
  preview(stream, "旧正文"); preview(stream, "新的正文"); assert.equal(project(snapshot(stream)).tools[0]?.preview?.content, "新的正文");
  stream.observe({ type: "pi", event: { type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 50, errorMessage: "retry" } });
  assert.equal(project(snapshot(stream)).tools[0]?.preview, null);
  preview(stream, "再次撰写", "second"); stream.finish("cancelled", null); assert.ok(project(snapshot(stream)).tools.every(tool => !tool.preview));
  const failed = new RunStream(randomUUID(), randomUUID()); failed.observe({ type: "pi", event: { type: "message_start", message: assistant() } });
  const message = preview(failed, "未完成"); message.stopReason = "error"; message.errorMessage = "生成失败";
  failed.observe({ type: "pi", event: { type: "message_end", message } }); assert.equal(project(snapshot(failed)).tools[0]?.preview, null);
});

test("旧 save_note 仅显式 report 生成预览，工具失败不伪装为保存成果", () => {
  const stream = new RunStream(randomUUID(), randomUUID()); stream.observe({ type: "pi", event: { type: "message_start", message: assistant() } });
  preview(stream, "普通笔记", "note", "save_note"); assert.equal(project(snapshot(stream)).tools.length, 0);
  preview(stream, "报告正文", "legacy-report", "save_note", { result: { kind: "report" } }); assert.equal(project(snapshot(stream)).tools[0]?.preview?.content, "报告正文");
  stream.observe({ type: "pi", event: { type: "tool_execution_end", toolCallId: "legacy-report", toolName: "save_note", result: { content: [{ type: "text", text: "保存失败" }], details: {} }, isError: true } });
  const tool = project(snapshot(stream)).tools[0]!; assert.equal(tool.status, "failed"); assert.equal(tool.preview, null); assert.equal(tool.summary, undefined);
});

test("讨论状态在终态与恢复快照中保持一致", () => {
  const stream = new RunStream(randomUUID(), randomUUID()); stream.discussion = { version: 2, phase: "evidence", scope: "已确认的范围" };
  const before = project(snapshot(stream)); assert.equal(before.discussion?.scope, "已确认的范围");
  stream.finish("completed", null); const events = snapshot(stream); const state = project(events); assert.deepEqual(state.discussion, stream.discussion);
  const done = events.find(event => event.body.type === "done"); assert.ok(done?.body.type === "done"); assert.deepEqual(done.body.data.discussion, stream.discussion);
});


test("实时预览替换与工具编号替换不会拼接旧正文，分片密钥前缀不外泄", async () => {
  const stream = new RunStream(randomUUID(), randomUUID(), redactor(["secret-key"])); const feed = stream.subscribe(() => assert.fail("overflow"));
  stream.observe({ type: "pi", event: { type: "message_start", message: assistant() } });
  preview(stream, "正文 sec"); assert.equal(project(snapshot(stream)).tools[0]?.preview?.content, "正文 ");
  preview(stream, "正文 secret-key 完成"); assert.equal(project(snapshot(stream)).tools[0]?.preview?.content, "正文 [redacted] 完成");
  preview(stream, "替换后的正文"); preview(stream, "另一个调用的正文", "replacement");
  const live = project(snapshot(stream)); assert.equal(live.tools.find(tool => tool.id === "report-call")?.preview, null); assert.equal(live.tools.find(tool => tool.id === "replacement")?.preview?.content, "另一个调用的正文");
  const final = preview(stream, "普通记录", "replacement", "save_note");
  stream.observe({ type: "pi", event: { type: "message_end", message: final } }); stream.finish("completed", null);
  const events = [...feed.snapshot]; for await (const event of feed.queue) events.push(event);
  assert.doesNotMatch(JSON.stringify(events), /secret-key|正文 sec/); assert.ok(project(events).tools.every(tool => !tool.preview));
});

test("来源和材料检索摘要保留真实编号、行页和摘录，过滤不可用链接", () => {
  const values: { name: string; args: Record<string, string | number | string[]>; result: unknown }[] = [
    { name: "read_source", args: { url: "https://example.com/source?token=private&topic=agent", auth: "hidden" }, result: { material_id: "m2", title: "原始资料", url: "https://example.com/source", cached: true, lines: [{ line: 3, page: 2, text: "实际正文" }], file: { key: "internal-file-key" } } },
    { name: "search_materials", args: { query: "观点", limit: 5 }, result: { total: 7, matches: [{ material_id: "m3", title: "来源", line: 4, page: 2, excerpt: "实际摘录", url: "https://user:pass@example.com/private" }] } },
    { name: "run_python", args: { title: "统计", code: "private code", material_ids: ["m2"] }, result: { calculation: { material_id: "m4" }, output_preview: "count=3" } },
  ];
  for (const [index, item] of values.entries()) {
    const message = assistant(); message.content = [{ type: "toolCall", id: `call-${index}`, name: item.name, arguments: item.args }];
    const tool = historyTools([message, { role: "toolResult", toolCallId: `call-${index}`, toolName: item.name, content: [{ type: "text", text: JSON.stringify(item.result) }] }])[0]!;
    assert.ok(tool.input); assert.ok(tool.summary); assert.doesNotMatch(JSON.stringify({ input: tool.input, summary: tool.summary }), /private|hidden|internal-file-key/);
    if (index === 0) { assert.equal(tool.input.url, "https://example.com/source?topic=agent"); assert.equal(tool.summary.cached, true); assert.equal(tool.summary.excerpt, "实际正文"); }
    if (index === 1) { assert.equal(tool.summary.count, 7); assert.equal(tool.summary.items?.[0]?.line, 4); assert.equal(tool.summary.items?.[0]?.page, 2); }
    if (index === 2) { assert.deepEqual(tool.input.materialIds, ["m2"]); assert.equal(tool.summary.materialId, "m4"); }
  }
});

test("单次完整参数分块发送、快照独立且旧客户端可忽略新增字段", async () => {
  const stream = new RunStream(randomUUID(), randomUUID()); const feed = stream.subscribe(() => assert.fail("overflow"));
  stream.observe({ type: "pi", event: { type: "message_start", message: assistant() } }); preview(stream, "甲".repeat(30000));
  const captured = stream.subscribe(() => assert.fail("overflow")); preview(stream, "改写");
  assert.equal(project([...captured.snapshot]).tools[0]?.preview?.content.length, 20000); captured.close();
  stream.finish("failed", null, { code: "FAILED", message: "失败", requestId: "r" });
  const events = [...feed.snapshot]; for await (const event of feed.queue) events.push(event);
  assert.ok(events.every(event => Buffer.byteLength(JSON.stringify(event)) < 20000));
  assert.ok(events.every(event => ["snapshot", "message.start", "tool.progress", "error", "done"].includes(event.body.type)));
  const updates = events.flatMap(event => event.body.type === "tool.progress" && event.body.data.previewDelta ? [event.body.data.previewDelta] : []);
  assert.equal(updates.slice(0, 5).map(item => item.delta).join("").length, 20000); assert.equal(updates[5]?.reset, true);
  assert.ok(project(events).tools.every(tool => !tool.preview));
});


test("最终参数无效或正文消失时撤回已有预览", () => {
  const stream = new RunStream(randomUUID(), randomUUID()); stream.observe({ type: "pi", event: { type: "message_start", message: assistant() } });
  const partial = preview(stream, "先前正文");
  const toolCall = { type: "toolCall" as const, id: "report-call", name: "save_report", arguments: {} };
  partial.content = [toolCall]; stream.observe({ type: "pi", event: { type: "message_update", message: partial, assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, toolCall, partial } } });
  assert.equal(project(snapshot(stream)).tools[0]?.preview, null);
});
