import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { z } from "zod";
import { SavedResearchResultSchema, resultMaterialIds, type SavedResearchResult } from "@consensus/web-contracts";
import { ResearchError } from "../research/errors.js";
import { toolFailure } from "../research/errors.js";
import { materialId, textResult, type WorkspaceAccess } from "./shared.js";

export function createSaveNoteTool(workspace: WorkspaceAccess) {
  return defineTool({
    name: "save_note", label: "保存研究笔记", executionMode: "sequential",
    description: "保存当前会话中的分析笔记，例如共识样本、竞争解释、反证、未解决问题或验证指标。title 写清主题，content 使用 Markdown；结论写明材料 ID 和行号或页码，references 列出相关材料。返回新 material_id，追加快照，不覆盖来源或旧笔记。笔记是 Agent 的记录，不视为外部证据。形成可交付报告时可用 result.kind=report 标记正式成果；共识、假设、自查可分别用 consensus、hypothesis、assessment 并填写对应字段，缺少证据的可选字段省略或明确未知，不能编造主体、概率、评分或独立评审。按需询问用户或提交可编辑计划可用 questions、plan；该格式不要求固定研究步骤或计划审批。普通笔记省略 result。引用必须属于当前会话，positions.claimIds 必须对应同一次保存的 claims.id。Web 会话会保存笔记及成果数据。",
    parameters: Type.Object({
      title: Type.String({ minLength: 1, maxLength: 160, pattern: "\\S", description: "笔记主题。" }),
      content: Type.String({ minLength: 1, maxLength: 20_000, pattern: "\\S", description: "Markdown 正文；区分原始事实、推断、假设和待验证问题。" }),
      references: Type.Optional(Type.Array(materialId, { maxItems: 30, uniqueItems: true, description: "本文依据的当前会话材料 ID；省略表示无关联材料。" })),
      result: Type.Optional(Type.Unsafe<SavedResearchResult>(z.toJSONSchema(SavedResearchResultSchema))),
    }, { additionalProperties: false }),
    async execute(_id, params, signal, _update, ctx) {
      try {
        signal?.throwIfAborted();
        const store = workspace(ctx);
        params.references?.forEach(id => store.get(id));
        const result = params.result && SavedResearchResultSchema.parse(params.result);
        if (result) {
          if (Buffer.byteLength(JSON.stringify(result)) > 100_000) throw new ResearchError("RESULT_TOO_LARGE", "成果字段超过容量。", "减少单次保存的条目，正文与原始材料仍分别保存。");
          const required = { consensus: "consensus", hypothesis: "hypotheses", assessment: "assessment", questions: "questions", plan: "plan" } as const;
          if (result.kind !== "report" && !result[required[result.kind]]) throw new ResearchError("RESULT_INVALID", "缺少对应的成果字段。", "填写 kind 对应的结构化内容，或省略 result 保存普通笔记。");
          resultMaterialIds(result).forEach(id => store.get(id));
          const claimIds = new Set(result.claims?.map(claim => claim.id));
          if (claimIds.size !== (result.claims?.length ?? 0) || result.consensus?.positions.some(position => position.claimIds.some(id => !claimIds.has(id)))) throw new ResearchError("RESULT_INVALID", "共识命题引用无效或重复。", "positions.claimIds 应引用本次 claims 内唯一的 id。");
        }
        const references = [...new Set([...(params.references ?? []), ...(result ? resultMaterialIds(result) : [])])];
        const material = store.add({ kind: "note", title: params.title, text: params.content, references, result });
        return textResult(store.describe(material));
      } catch (error) {
        if (error instanceof z.ZodError) throw toolFailure("save_note", new ResearchError("RESULT_INVALID", `成果字段无效：${error.issues.slice(0, 5).map(issue => issue.path.join(".") || "result").join("、")}。`, "检查对应成果的必填字段、非空内容、唯一编号和字段类型后重新保存。"), signal);
        throw toolFailure("save_note", error, signal);
      }
    },
  });
}
