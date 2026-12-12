import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { toolFailure } from "../research/errors.js";
import { materialKind, textResult, type WorkspaceAccess } from "./shared.js";

export function createSearchMaterialsTool(workspace: WorkspaceAccess) {
  return defineTool({
    name: "search_materials", label: "检索研究材料", executionMode: "parallel",
    description: "在当前会话已保存的来源、搜索记录、笔记、计算及输出文件中进行不区分大小写的文字查找。用于找回材料 ID、相关段落及引用位置，不发起网页搜索。query 省略或留空时列出材料；非空时按完整短语匹配，每份材料返回首个匹配位置和相邻文本。返回 material_id、资料类型、来源 URL、行号和可用的 PDF 页码；用 read_material 读取上下文。计算输出文件仅检索标题和前 2000 字符摘要，完整内容用 read_material 按需读取；结果的 search_scope 与 indexed_text 表示检索范围。没有结果时可缩短短语或更换同义词，不能据此断定原始资料不存在该事实。",
    parameters: Type.Object({
      query: Type.Optional(Type.String({ maxLength: 200, description: "要查找的完整短语，例如 毛利率；留空列出材料。" })),
      kind: Type.Optional(materialKind),
      offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 100_000, description: "分页起点，省略为 0；下一页使用返回的 next_offset。" })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: "返回材料数，省略为 10。" })),
    }, { additionalProperties: false }),
    async execute(_id, params, signal, _update, ctx) {
      try {
        signal?.throwIfAborted();
        return textResult(workspace(ctx).search(params.query ?? "", params.kind, params.offset, params.limit));
      } catch (error) { throw toolFailure("search_materials", error, signal); }
    },
  });
}
