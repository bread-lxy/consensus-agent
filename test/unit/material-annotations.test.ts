import test from "node:test";
import assert from "node:assert/strict";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { SavedResearchResultSchema } from "@consensus/web-contracts";
import { createSaveNoteTool } from "../../src/tools/save-note.js";
import { ResearchWorkspace } from "../../src/research/workspace.js";
import { researchDocuments } from "../../src/web/results.js";
import { exportResearch } from "../../src/web/exports.js";
import type { ResearchResults } from "@consensus/web-contracts";

function note(workspace: ResearchWorkspace, materialAnnotations: unknown[]) {
  const tool: ToolDefinition = createSaveNoteTool(() => workspace);
  return tool.execute("annotation-test", { title: "研究成果", content: "保留查明的来源信息。", result: { kind: "report", materialAnnotations } }, undefined, undefined, {} as Parameters<ToolDefinition["execute"]>[4]);
}
test("材料用途只采用已保存标注，部分更新保留来源字段，快照恢复保持一致", async () => {
  const workspace = new ResearchWorkspace();
  const source = workspace.add({ kind: "source", title: "公开资料", text: "正文", author: "原作者" });
  assert.equal(workspace.describe(source).purpose, undefined);
  await note(workspace, [{ materialId: source.id, purpose: "sampling", publisher: "原始发布者", sourceGroup: "原始披露" }]);
  await note(workspace, [{ materialId: source.id, purpose: "counter_evidence" }]);
  assert.equal(workspace.describe(source).purpose, "counter_evidence");
  assert.equal(workspace.describe(source).publisher, "原始发布者");
  assert.equal(workspace.describe(source).source_group, "原始披露");
  assert.deepEqual(workspace.get("m2").references, ["m1"]);
  const restored = new ResearchWorkspace(workspace.scope);
  restored.restoreState(workspace.exportState());
  assert.deepEqual(restored.describe(restored.get("m1")), workspace.describe(source));
  assert.equal(restored.get("m2").result?.materialAnnotations?.[0]?.purpose, "sampling");
});
test("材料标注拒绝外部材料、重复编号和无效用途，旧快照仍可恢复", async () => {
  const workspace = new ResearchWorkspace();
  workspace.add({ kind: "source", title: "当前来源", text: "正文" });
  await assert.rejects(note(workspace, [{ materialId: "m99", purpose: "directed" }]), /MATERIAL_NOT_FOUND/);
  assert.equal(SavedResearchResultSchema.safeParse({ kind: "report", materialAnnotations: [{ materialId: "m1", purpose: "inferred" }] }).success, false);
  await assert.rejects(note(workspace, [{ materialId: "m1", purpose: "sampling" }, { materialId: "m1", purpose: "directed" }]), /RESULT_INVALID/);
  assert.equal(workspace.exportState().materials.length, 1);
  const restored = new ResearchWorkspace(workspace.scope); restored.restoreState(workspace.exportState());
  assert.equal(restored.describe(restored.get("m1")).purpose, undefined);
});

test("CSV保留发布者、来源分组和真实用途，普通回答仍可指定导出", async () => {
  const workspace = new ResearchWorkspace();
  workspace.add({ kind: "source", title: "公开资料", text: "正文" });
  await note(workspace, [{ materialId: "m1", publisher: "机构甲", sourceGroup: "原始披露", purpose: "counter_evidence" }]);
  const value: ResearchResults = { sessionId: "session", context: {}, model: { source: "trial", providerId: "test", modelId: "test" }, messages: [], tools: [], materials: [], run: null,
    ...researchDocuments([{ id: "ordinary", role: "assistant", finished: true, blocks: [{ index: 0, channel: "text", text: "# 最终报告\n完整普通回复" }] }], workspace) };
  const csv = exportResearch(value, workspace, "csv").body;
  assert.match(csv, /author,publisher,source_group,purpose,published_at/);
  assert.match(csv, /机构甲,原始披露,counter_evidence/);
  assert.match(exportResearch(value, workspace, "markdown", "ordinary").body, /完整普通回复/);
  assert.doesNotMatch(exportResearch(value, workspace, "markdown").body, /完整普通回复/);
});
