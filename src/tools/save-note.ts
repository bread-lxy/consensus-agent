import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { toolFailure } from "../research/errors.js";
import { materialId, textResult, type WorkspaceAccess } from "./shared.js";

export function createSaveNoteTool(workspace: WorkspaceAccess) {
  return defineTool({
    name: "save_note", label: "保存研究笔记", executionMode: "sequential",
    description: "保存当前会话中的分析笔记，例如共识样本、竞争解释、反证、未解决问题或验证指标，便于长研究中重新读取。title 写清主题，content 使用 Markdown；需要证据的结论写明材料 ID 和行号或页码，references 列出相关材料 ID。返回新 material_id，追加独立快照，不覆盖来源或旧笔记。更新判断时说明哪些内容发生变化并引用旧笔记。笔记是 Agent 的记录，不视为外部证据；来源读取和计算会自动保存，无需重复抄写全文。本会话结束后不持久保存。",
    parameters: Type.Object({
      title: Type.String({ minLength: 1, maxLength: 160, pattern: "\\S", description: "笔记主题。" }),
      content: Type.String({ minLength: 1, maxLength: 20_000, pattern: "\\S", description: "Markdown 正文；区分原始事实、推断、假设和待验证问题。" }),
      references: Type.Optional(Type.Array(materialId, { maxItems: 30, uniqueItems: true, description: "本文依据的当前会话材料 ID；省略表示无关联材料。" })),
    }, { additionalProperties: false }),
    async execute(_id, params, signal, _update, ctx) {
      try {
        signal?.throwIfAborted();
        const store = workspace(ctx);
        params.references?.forEach(id => store.get(id));
        const material = store.add({ kind: "note", title: params.title, text: params.content, references: params.references });
        return textResult(store.describe(material));
      } catch (error) { throw toolFailure("save_note", error, signal); }
    },
  });
}
