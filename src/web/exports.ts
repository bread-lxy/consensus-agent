import { stringify } from "csv-stringify/sync";
import type { MaterialDescription, ResearchResults } from "@consensus/web-contracts";
import type { ResearchWorkspace } from "../research/workspace.js";
import { WebError } from "./errors.js";
export const csvOptions = { header: true, bom: true, escape_formulas: true, cast: { string: (value: string) => /^[\t\r\n]|^\s*[=+\-@＝＋－＠]/u.test(value) ? `'${value}` : value } };

export function exportResearch(results: ResearchResults, workspace: ResearchWorkspace, format: "markdown" | "json" | "csv", messageId?: string, documentId?: string) {
  const materials = workspace.exportRecoveryState().materials.map(item => ({ ...workspace.describe(workspace.get(item.id)), text: item.text }));
  if (format === "json") return { type: "application/json; charset=utf-8", name: "research.json", body: JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), ...results, materials }, null, 2) };
  if (format === "csv") return { type: "text/csv; charset=utf-8", name: "evidence.csv", body: stringify(materials.map(item => ({
    material_id: item.material_id, kind: item.kind, title: item.title, url: item.url, author: item.author,
    publisher: item.publisher, source_group: item.source_group, purpose: item.purpose, published_at: item.published_at,
    retrieved_at: item.retrieved_at, created_at: item.created_at, sha256: item.sha256, indexed_text: item.indexed_text,
    references: item.references?.join("; "), warnings: item.warnings?.join("; "), text: item.text,
  })), { ...csvOptions, columns: ["material_id", "kind", "title", "url", "author", "publisher", "source_group", "purpose", "published_at", "retrieved_at", "created_at", "sha256", "indexed_text", "references", "warnings", "text"] }) };
  const document = documentId ? results.documents.find(value => value.id === documentId)
    : messageId ? results.documents.find(value => value.messageId === messageId)
    : results.documents.findLast(value => value.kind === "note" && value.result?.kind === "report");
  if (!document) throw new WebError("REPORT_NOT_FOUND", documentId || messageId ? "选定的结果版本不存在或尚未完成。" : "尚无可导出的正式研究报告。", 404);
  return { type: "text/markdown; charset=utf-8", name: "research.md", body: `${document.markdown}\n\n## 材料索引\n\n${materialIndex(materials)}\n` };
}
function materialIndex(materials: MaterialDescription[]) {
  return materials.map(item => `- ${item.material_id}: ${item.title.replace(/[\r\n]/g, " ")}${item.url ? ` — <${item.url}>` : ""}${item.published_at ? `；发布日期 ${item.published_at}` : ""}${item.retrieved_at ? `；读取时间 ${item.retrieved_at}` : ""}`).join("\n");
}
