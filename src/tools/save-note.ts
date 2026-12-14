import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { z } from "zod";
import { SavedResearchResultSchema, resultMaterialIds, validateNotebookReferences, type SavedResearchResult } from "@consensus/web-contracts";
import { ResearchError } from "../research/errors.js";
import { toolFailure } from "../research/errors.js";
import { materialId, textResult, type WorkspaceAccess } from "./shared.js";

const noteFields = {
  title: Type.String({ minLength: 1, maxLength: 160, pattern: "\\S", description: "笔记或报告标题。" }),
  content: Type.String({ minLength: 1, maxLength: 20_000, pattern: "\\S", description: "Markdown 正文；区分原始事实、推断、假设和待验证问题。" }),
  references: Type.Optional(Type.Array(materialId, { maxItems: 30, uniqueItems: true, description: "本文依据的当前会话材料 ID；省略表示无关联材料。" })),
};

/** 正式报告沿用笔记的校验与保存路径，工具名称让网页在正文到达时就能识别草稿。 */
export function createReportTool(workspace: WorkspaceAccess) {
  const save = createSaveNoteTool(workspace);
  return defineTool({
    name: "save_report", label: "撰写研究报告", executionMode: "sequential",
    description: "保存正式报告。title 填报告标题，content 填完整 Markdown 正文，references 列出引用的真实材料编号。正文包含关键判断与限制，材料引用紧邻对应论断。单独的分析笔记和结构化成果使用 save_note。",
    parameters: Type.Object(noteFields, { additionalProperties: false }),
    execute: (id, input, signal, update, ctx) => save.execute(id, { ...input, result: { kind: "report" } }, signal, update, ctx),
  });
}

export function createSaveNoteTool(workspace: WorkspaceAccess, mode: "default" | "web" | "discussion" = "default") {
  const delivery = mode === "discussion" ? "等待用户完成讨论后再保存" : mode === "web" ? "优先使用 save_report 保存正文" : "用 result.kind=report 保存报告正文及已有结构化字段";
  const form = mode === "discussion" ? "用户讨论必须使用 present_discussion。" : "按需询问用户或提交可编辑计划可用 questions、plan；该格式不要求固定研究步骤或计划审批。";
  return defineTool({
    name: "save_note", label: "保存研究笔记", executionMode: "sequential",
    description: "保存当前会话中的分析笔记，例如共识样本、竞争解释、反证、未解决问题或验证指标。title 写清主题，content 使用 Markdown；结论写明材料 ID 和行号或页码，references 列出相关材料。返回新 material_id，追加快照，不覆盖来源或旧笔记。笔记是 Agent 的记录，不视为外部证据。形成需要交付的完整报告时，" + delivery + "；日常问答仍使用对话消息。共识、假设、自查可分别用 consensus、hypothesis、assessment 并填写对应字段，缺少证据的可选字段省略或明确未知，不能编造主体、概率、评分或独立评审。" + form + "图表可用 result.figures 为已保存图像 materialId 登记 period、unit、points（label、value、evidenceIds）；未知 value 用 null，不从图像猜测数值。materialAnnotations 可为已有材料登记研究用途 purpose（sampling、directed、counter_evidence）、发布者 publisher 和来源分组 sourceGroup；只登记实际查明的信息，不按研究阶段推定，未知时省略。调查、采样范围、研究覆盖、来源关系与逐条论断自查可按已有事实保存到 result.notebook；核查引文填写真实 materialId、startLine、可选 endLine 与 quote，原文必须匹配。计算标注只补充已有计算记录的 unit、period，不替代 Python 的真实执行记录。仅保存记录、材料标注或图表说明时使用 result.kind=record，不生成正式报告或交互表单；普通正文笔记也可以省略 result。引用必须属于当前会话，positions.claimIds 必须对应同一次保存的 claims.id。Web 会话会保存笔记及成果数据。",
    parameters: Type.Object({
      ...noteFields,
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
          if (result.kind !== "report" && result.kind !== "record" && !result[required[result.kind]]) throw new ResearchError("RESULT_INVALID", "缺少对应的成果字段。", "填写 kind 对应的结构化内容，或省略 result 保存普通笔记。");
          resultMaterialIds(result).forEach(id => store.get(id));
          if (result.notebook) try { validateNotebookReferences(result.notebook, id => store.get(id)); }
          catch (error) { throw new ResearchError("RESULT_INVALID", error instanceof Error ? error.message : "研究记录引用无效。", "使用当前会话材料、真实计算和检索编号，并核对核查引文的行号与原文。"); }
          for (const figure of result.figures ?? []) {
            if (!/^image\/(png|jpeg|webp|gif)$/.test(store.get(figure.materialId).file?.mediaType ?? "")) throw new ResearchError("RESULT_INVALID", "图表说明必须关联当前会话已保存的图像材料。", "先保存图表，再用它的 material_id 登记期间、单位、逐点数值和证据；未知值省略或使用 null。");
          }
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
