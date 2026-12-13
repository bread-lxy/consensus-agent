import test from "node:test";
import assert from "node:assert/strict";
import { researchNotebook } from "../../src/web/notebook.js";
import { ResearchWorkspace } from "../../src/research/workspace.js";
import type { ResearchNotebookState, RunView } from "@consensus/web-contracts";

test("研究记录保留真实笔记版本、引用、来源关系和计算，不创建研究阶段", () => {
  const workspace = new ResearchWorkspace();
  const source = workspace.add({ kind: "source", title: "证据", text: "可核查的原文" });
  const search = workspace.add({ kind: "search", title: "搜索", text: JSON.stringify({ query: "真实查询", provider: "tavily", results: [{ url: "https://example.com", title: "来源", snippet: "摘要" }] }) });
  const calculation = workspace.add({ kind: "calculation", title: "计算结果", text: "{}", calculation: { toolCallId: "call-calc", code: "print(0)", inputs: [source.id],
    execution: "succeeded", logs: "0", finished: true, cleanup: "delete_accepted", files: [{ name: "result.csv", status: "failed", reason: "文件未生成" }],
    sandboxId: "private-id", sandboxService: "https://private-service" } });
  const first = workspace.add({ kind: "note", title: "核查记录", text: "记录正文", result: { kind: "record", notebook: {
    sampling: { objective: "核查", propositions: ["判断"], actorTypes: [], regions: [], period: "2026", sourceTypes: [], inclusionRules: [], exclusionRules: [] },
    coverage: { summary: "已取得一份证据", coverage: [{ dimension: "来源", item: "公开网页", status: "partial", evidenceIds: [source.id], searchIds: [search.id], note: "还需补充" }], unresolved: ["独立性"], contradictions: [], rejectedHypotheses: [], nextActions: ["核查来源"] },
    propositions: [{ label: "待核查论断", scope: { period: "2026" } }],
    sourceLinks: [{ evidenceId: source.id, originalEvidenceId: source.id, relationship: "quotes", proofQuote: "原文", basis: "来源自己标示" }],
    claimAudits: [{ statement: "论断", verdict: "insufficient", reason: "样本有限", evidenceLocations: [{ materialId: source.id, quote: "可核查的原文", startLine: 1 }] }],
    calculations: [{ materialId: calculation.id, unit: "个", period: "2026" }],
  } } });
  const report = workspace.add({ kind: "note", title: "正式报告", text: "保存的报告正文", result: { kind: "report", summary: "摘要" } });
  workspace.add({ kind: "note", title: "新覆盖", text: "覆盖更新", result: { kind: "record", notebook: { coverage: {
    summary: "需要更多证据", coverage: [], unresolved: [], contradictions: [], rejectedHypotheses: [], nextActions: [] } } } });
  const state = researchNotebook("session", workspace, [], null);
  assert.equal(state.version, 3); assert.equal(state.samplingPlans[0]?.version, 1); assert.equal(state.samplingPlans[0]?.createdAt, first.createdAt);
  assert.equal(state.work?.version, 3); assert.equal(state.work?.summary, "需要更多证据");
  assert.equal(state.audits[0]?.assessmentId, first.id); assert.equal(state.audits[0]?.evidenceLocations[0]?.materialId, source.id);
  assert.equal(state.sourceLinks[0]?.createdAt, first.createdAt); assert.equal(state.propositions[0]?.label, "待核查论断");
  assert.deepEqual(state.investigations.map(item => [item.id, item.status, item.role]), [[report.id, "saved", "writer"]]);
  assert.equal(state.investigations[0]?.findings, report.text); assert.deepEqual(state.investigations[0]?.figures, []);
  assert.equal(state.searches[0]?.id, search.id); assert.equal(state.searches[0]?.status, "succeeded");
  assert.equal(state.calculations[0]?.unit, "个"); assert.equal(state.calculations[0]?.period, "2026");
  assert.deepEqual(state.calculations[0]?.evidenceIds, [source.id]); assert.equal(state.calculations[0]?.files[0]?.status, "failed");
  assert.ok(!JSON.stringify(state).includes("private-")); assert.equal(state.usage, null);
});

test("已保存消息用量与单次运行分开，费用未知不变成零，失败检索保留真实查询", () => {
  const messages = [{ role: "assistant", provider: "provider", model: "model", usage: { input: 10, output: 2, cacheRead: 3, cacheWrite: 4, totalTokens: 19, cost: { total: 0.05 } },
    content: [{ type: "toolCall", id: "s1", name: "search_web", arguments: { query: "失败的查询" } }] },
  { role: "toolResult", toolName: "search_web", toolCallId: "s1", isError: true, timestamp: 1000, content: [{ type: "text", text: "搜索服务失败" }] },
  { role: "assistant", provider: "provider", model: "model", usage: { input: 4, output: 2, cost: { total: 0 } }, content: [{ type: "text", text: "回答" }] },
  { role: "assistant", model: "__proto__", usage: { input: -1, output: NaN }, content: [] }];
  const run = { id: "latest", used: { modelRequests: 1, toolCalls: 0 } } as unknown as RunView;
  const state = researchNotebook("session", new ResearchWorkspace(), messages, run);
  assert.equal(state.run?.used.modelRequests, 1); assert.equal(state.usage?.scope, "saved_messages");
  assert.equal(state.usage?.toolCalls, 1); assert.deepEqual(state.usage?.tokens, { input: 14, output: 4, cacheRead: 3, cacheWrite: 4 });
  assert.equal(state.usage?.modelUsage["provider/model"]?.modelRequests, 2); assert.equal(state.usage?.modelUsage["provider/model"]?.costUsd, 0.05);
  assert.equal(state.usage?.modelUsage["__proto__"]?.modelRequests, 1); assert.equal(state.usage?.modelUsage["__proto__"]?.costUsd, undefined);
  assert.equal(state.searches[0]?.status, "failed"); assert.equal(state.searches[0]?.query, "失败的查询"); assert.equal(state.searches[0]?.createdAt, new Date(1000).toISOString());
  assert.equal(state.searches[0]?.provider, "未记录"); assert.equal(state.searches[0]?.error, "搜索服务失败");
});

test("旧材料和交互记录保持可读，未知搜索不伪造结果，投影不修改保存数据", () => {
  const workspace = new ResearchWorkspace();
  workspace.add({ kind: "search", title: "旧文本", text: "非 JSON 历史材料" });
  const note = workspace.add({ kind: "note", title: "分析", text: "旧笔记" });
  workspace.add({ kind: "note", title: "问题", text: "请确认", result: { kind: "questions", questions: { title: "问题", questions: [{ id: "q1", prompt: "范围", options: [{ label: "全部" }] }] } } });
  const before = structuredClone(workspace.exportRecoveryState());
  const state: ResearchNotebookState = researchNotebook("session", workspace, [{ role: "user", content: "问题" }], null);
  assert.deepEqual(state.searches, []); assert.equal(state.work, null); assert.equal(state.usage, null);
  assert.equal(state.investigations.length, 1); assert.equal(state.investigations[0]?.id, note.id);
  assert.deepEqual(workspace.exportRecoveryState(), before);
});
