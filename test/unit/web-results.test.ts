import test from "node:test";
import assert from "node:assert/strict";
import { ResearchWorkspace } from "../../src/research/workspace.js";
import { researchDocuments } from "../../src/web/results.js";
import type { MessageView } from "@consensus/web-contracts";
const answer = (id: string, text: string): MessageView => ({ id, role: "assistant", finished: true, blocks: [{ index: 0, channel: "text", text }] });

test("报告版本排除转为 Markdown 的原始来源，只保留完成的回答与笔记", () => {
  const workspace = new ResearchWorkspace();
  workspace.add({ kind: "source", title: "网页来源", text: "# 提取正文", mediaType: "text/markdown", file: { id: "file", name: "source.html", mediaType: "text/markdown", size: 28, sha256: "hash" } });
  workspace.add({ kind: "note", title: "核查记录", text: "独立核查正文" });
  workspace.add({ kind: "artifact", title: "计算数据", text: "CSV 摘要" });
  const result = researchDocuments([answer("a1", "早期回答"), answer("a2", "最新回答"), { ...answer("error", "失败"), error: "连接失败" }, { ...answer("tool", "调用工具"), hasTools: true }], workspace);
  assert.deepEqual(result.documents.map(document => document.id), ["answer:a1", "answer:a2", "material:m2"]);
  assert.deepEqual(result.documents.map(document => document.markdown), ["早期回答", "最新回答", "独立核查正文"]);
  assert.equal(workspace.exportRecoveryState().materials.length, 3);
  assert.equal(result.sections[0]?.category, "revisions");
});

test("分区保留原始章节、表格和引用，不解析代码块里的标题或补写结论", () => {
  const markdown = '# 研究报告\n\n## 共识与分歧\n\n| 观点 | 来源 |\n| --- | --- |\n| 公开证据 | m1:L2 |\n\n### 共识范围\n局部成立\n\n## 非共识假设\n需要检验\n\n## 局限与核查\n证据缺口\n\n```markdown\n## 共识\n示例\n```\n\n## 其他说明\n保留原文';
  const result = researchDocuments([answer("a", markdown)], new ResearchWorkspace());
  assert.deepEqual(result.sections.map(section => section.category), ["consensus", "hypotheses", "revisions"]);
  assert.match(result.sections[0]!.markdown, /\| 公开证据 \| m1:L2 \|/);
  assert.match(result.sections[0]!.markdown, /### 共识范围/);
  assert.equal(result.sections[0]!.line, 3);
  assert.equal(result.sections[1]!.markdown, "## 非共识假设\n需要检验");
  assert.ok(result.sections[2]!.markdown.includes("```markdown"));
  assert.equal(result.documents[0]!.markdown, markdown);
});
