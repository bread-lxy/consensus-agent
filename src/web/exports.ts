import { stringify } from "csv-stringify/sync";
import type { MaterialDescription, ResearchResults } from "@consensus/web-contracts";
import type { ResearchWorkspace } from "../research/workspace.js";
import { WebError } from "./errors.js";
export const csvOptions = { header: true, bom: true, escape_formulas: true, cast: { string: (value: string) => /^[\t\r\n]|^\s*[=+\-@＝＋－＠]/u.test(value) ? `'${value}` : value } };

export function exportResearch(results: ResearchResults, workspace: ResearchWorkspace, format: "markdown" | "json" | "csv", messageId?: string) {
  const materials = workspace.exportRecoveryState().materials.map(item => ({ ...workspace.describe(workspace.get(item.id)), text: item.text }));
  if (format === "json") return { type: "application/json; charset=utf-8", name: "research.json", body: JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), ...results, materials }, null, 2) };
  if (format === "csv") return { type: "text/csv; charset=utf-8", name: "evidence.csv", body: stringify(materials.map(item => ({
    material_id: item.material_id, kind: item.kind, title: item.title, url: item.url, author: item.author, published_at: item.published_at,
    retrieved_at: item.retrieved_at, created_at: item.created_at, sha256: item.sha256, indexed_text: item.indexed_text,
    references: item.references?.join("; "), warnings: item.warnings?.join("; "), text: item.text,
  })), { ...csvOptions, columns: ["material_id", "kind", "title", "url", "author", "published_at", "retrieved_at", "created_at", "sha256", "indexed_text", "references", "warnings", "text"] }) };
  const message = messageId ? results.messages.find(value => value.id === messageId && value.role === "assistant")
    : results.messages.findLast(value => value.role === "assistant" && value.finished && !value.error && !value.hasTools && value.blocks.some(block => block.channel === "text" && block.text));
  if (!message) throw new WebError("REPORT_NOT_FOUND", "尚无可导出的完整回答。", 404);
  const body = message.blocks.filter(block => block.channel === "text").map(block => block.text).join("\n\n");
  return { type: "text/markdown; charset=utf-8", name: "research.md", body: `${body}\n\n## 材料索引\n\n${materialIndex(materials)}\n` };
}
function materialIndex(materials: MaterialDescription[]) {
  return materials.map(item => `- ${item.material_id}: ${item.title.replace(/[\r\n]/g, " ")}${item.url ? ` — <${item.url}>` : ""}${item.published_at ? `；发布日期 ${item.published_at}` : ""}${item.retrieved_at ? `；读取时间 ${item.retrieved_at}` : ""}`).join("\n");
}
