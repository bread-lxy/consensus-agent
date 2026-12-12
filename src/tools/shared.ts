import { Type } from "typebox";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ResearchWorkspace } from "../research/workspace.js";

export type WorkspaceAccess = (context: Pick<ExtensionContext, "sessionManager">) => ResearchWorkspace;
export const materialId = Type.String({ maxLength: 16, pattern: "^m[1-9][0-9]*$", description: "当前会话工具返回的 material_id，例如 m3；不能使用 URL、路径或其他会话的 ID。" });
export const materialKind = Type.Union((["source", "search", "note", "calculation", "artifact"] as const).map(value => Type.Literal(value)), { description: "可选过滤：source 原始来源、search 搜索记录、note 分析笔记、calculation 计算记录、artifact 计算文件。" });
export function textResult(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }], details: {} };
}
