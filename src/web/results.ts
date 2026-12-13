import { fromMarkdown } from "mdast-util-from-markdown";
import type { MessageView, ResearchDocument, ResearchSection } from "@consensus/web-contracts";
import type { ResearchWorkspace } from "../research/workspace.js";

const categoryOf = (title: string): ResearchSection["category"] | undefined => {
  if (/(?:非共识|待验证|假设|验证方向|验证条件|检验方向|验证计划|hypothes|non.consensus|validation)/i.test(title)) return "hypotheses";
  if (/(?:共识|分歧|主流观点|主要观点|各方看法|不同观点|争议|竞争解释|consensus|disagreement|competing explanations)/i.test(title)) return "consensus";
  if (/(?:核查|反证|反对证据|局限|不确定|研究边界|限制条件|待解决|证据缺口|评审|review|limitations|uncertaint|counter.evidence)/i.test(title)) return "revisions";
  return undefined;
};
function textOf(node: { type: string; value?: string; children?: unknown[] }): string {
  return node.value ?? node.children?.map(child => textOf(child as typeof node)).join("") ?? "";
}
/** 只整理已经保存的研究原文；Markdown 解析器提供章节边界，不补写结论或评分。 */
export function researchDocuments(messages: MessageView[], workspace: ResearchWorkspace) {
  const documents: ResearchDocument[] = messages.filter(message => message.role === "assistant" && message.finished && !message.error && !message.hasTools)
    .map((message, index) => ({ id: `answer:${message.id}`, kind: "answer" as const, role: "response" as const, messageId: message.id, title: `对话回答 ${index + 1}`,
      markdown: message.blocks.filter(block => block.channel === "text").map(block => block.text).join("\n\n"),
      createdAt: message.timestamp ? new Date(message.timestamp).toISOString() : undefined })).filter(document => document.markdown.trim());
  for (const material of workspace.exportRecoveryState().materials) {
    // 来源文件即使转换为 Markdown，也只是来源；原始 HTML 不会成为报告版本。
    if (material.kind === "note") documents.push({ id: `material:${material.id}`, kind: "note", materialId: material.id,
      role: material.result?.kind === "report" ? "report" : material.result?.kind === "questions" || material.result?.kind === "plan" ? "response" : "note",
      result: material.result, title: material.title, markdown: material.text, createdAt: material.createdAt });
  }
  const sections: ResearchSection[] = [];
  for (const document of documents) {
    const headings = fromMarkdown(document.markdown).children.flatMap(node => {
      if (node.type === "heading") return [{ title: textOf(node), depth: node.depth, position: node.position }];
      // 模型常使用独立加粗行表示小节；按 Markdown AST 确认边界，代码块不会被误识别。
      if (node.type === "paragraph" && node.children.length === 1 && node.children[0]?.type === "strong") return [{ title: textOf(node), depth: 2, position: node.position }];
      return [];
    });
    const ranges: { category: ResearchSection["category"]; end: number }[] = [];
    for (const [index, heading] of headings.entries()) {
      const title = heading.title, category = categoryOf(title), start = heading.position?.start.offset;
      if (!category || start === undefined || ranges.some(range => range.category === category && start < range.end)) continue;
      const end = headings.slice(index + 1).find(next => next.depth <= heading.depth)?.position?.start.offset ?? document.markdown.length;
      sections.push({ id: `${document.id}:section:${index}`, documentId: document.id, title, category,
        markdown: document.markdown.slice(start, end).trim(), line: heading.position!.start.line });
      ranges.push({ category, end });
    }
    const category = categoryOf(document.title);
    if (category && !sections.some(section => section.documentId === document.id && section.category === category)) {
      sections.push({ id: `${document.id}:whole`, documentId: document.id, title: document.title, category, markdown: document.markdown, line: 1 });
    }
    if (document.kind === "answer" && (headings.some(heading => /^(?:研究报告|研究成果|research report|final report|最终报告|完整报告)/i.test(heading.title)) || new Set(sections.filter(section => section.documentId === document.id).map(section => section.category)).size >= 2)) {
      document.role = "report";
      document.title = headings[0]?.title ?? "研究报告";
    }
  }
  documents.sort((left, right) => (left.createdAt ? Date.parse(left.createdAt) : 0) - (right.createdAt ? Date.parse(right.createdAt) : 0));
  const versions = new Map<string, number>();
  for (const document of documents) {
    if (document.role === "response") continue;
    const key = document.result?.kind ?? document.role ?? document.kind;
    document.version = (versions.get(key) ?? 0) + 1; versions.set(key, document.version);
  }
  return { documents, sections };
}
