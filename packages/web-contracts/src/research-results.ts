import { z } from "zod";
import { ResultNotebookSchema, notebookMaterialIds } from "./research-notebook.js";

const text = z.string().max(12000), short = z.string().trim().min(1).max(300);
const materialId = z.string().regex(/^m[1-9]\d*$/);
const ids = z.array(materialId).max(60);
const stance = z.enum(["supports", "opposes", "uncertain"]);
export const ResultMaterialAnnotationSchema = z.strictObject({
  materialId, purpose: z.enum(["sampling", "directed", "counter_evidence"]).optional(),
  publisher: short.optional(), sourceGroup: short.optional(),
});
export const ResultClaimSchema = z.strictObject({
  id: short, actor: short, subject: short, statement: text.trim().min(1), stance, evidenceIds: ids,
  quote: text.optional(), period: text.optional(), metric: text.optional(), value: z.number().nullable().optional(), unit: short.optional(),
});
export const ResultConsensusSchema = z.strictObject({
  question: short, summary: text.trim().min(1), samplingRules: text.optional(), asOf: short.optional(), limitations: z.array(text).max(50).optional(),
  evidenceIds: ids, positions: z.array(z.strictObject({ subject: short, label: short, stance, actors: z.array(short).max(100), claimIds: z.array(short).max(100) })).max(100),
});
export const ResultHypothesisSchema = z.strictObject({
  title: short, statement: text.trim().min(1), divergence: text.optional(), mechanism: text.optional(), prediction: text.optional(),
  falsifier: text.optional(), resolutionDate: short.optional(), probability: z.number().min(0).max(1).nullable().optional(),
  status: z.enum(["candidate", "supported", "rejected", "pending", "resolved"]).optional(),
  evidenceIds: ids, counterEvidenceIds: ids.optional(), counterEvidenceSearch: text.optional(), outcome: text.optional(),
  resolution: z.strictObject({ verdict: z.enum(["confirmed", "refuted", "inconclusive"]), evidenceIds: ids, resolvedAt: short, quote: text }).optional(),
});
export const ResultAssessmentSchema = z.strictObject({
  // 保存模型自查的真实记录；独立评审必须由独立执行服务提供，不能由模型自报。
  passed: z.boolean().nullable().optional(), rubricVersion: short.optional(),
  dimensions: z.array(z.strictObject({ key: short, label: short, score: z.number().min(0).max(4).nullable(), reason: text })).max(30),
  findings: z.array(z.strictObject({ code: short, severity: z.enum(["info", "warning", "error"]), message: text, evidenceIds: ids })).max(100),
  criteria: z.array(text).max(50), suggestedActions: z.array(text).max(50),
});
/** 图片只引用已保存材料；数值及每点证据由实际研究记录提供。 */
export const ResultFigureSchema = z.strictObject({
  materialId, period: short.optional(), unit: short.optional(), evidenceIds: ids.optional(),
  points: z.array(z.strictObject({ label: short, value: z.number().nullable(), evidenceIds: ids })).max(500).optional(),
});
export type ResultFigure = z.infer<typeof ResultFigureSchema>;
export const ResultQuestionsSchema = z.strictObject({ title: short, questions: z.array(z.strictObject({
  id: short, header: short.optional(), prompt: text.trim().min(1), options: z.array(z.strictObject({ id: short.optional(), label: short, description: text.optional() })).max(20), allowCustom: z.boolean().optional(),
})).min(1).max(12) }).superRefine((value, ctx) => { if (new Set(value.questions.map(item => item.id)).size !== value.questions.length) ctx.addIssue({ code: "custom", message: "问题编号必须唯一", path: ["questions"] }); });
export const ResultPlanSchema = z.strictObject({ title: short, objective: text.trim().min(1), scope: text.trim().min(1),
  steps: z.array(z.strictObject({ id: short, title: short, description: text.trim().min(1) })).min(1).max(30), deliverables: z.array(text.trim().min(1)).min(1).max(30), constraints: z.array(text.trim().min(1)).max(30),
}).superRefine((value, ctx) => { if (new Set(value.steps.map(item => item.id)).size !== value.steps.length) ctx.addIssue({ code: "custom", message: "步骤编号必须唯一", path: ["steps"] }); });
/** 成果格式仅描述已完成的记录，不规定研究步骤或审批顺序。 */
export const SavedResearchResultSchema = z.strictObject({
  kind: z.enum(["report", "consensus", "hypothesis", "assessment", "questions", "plan", "record"]),
  summary: text.optional(), claims: z.array(ResultClaimSchema).max(100).optional(), consensus: ResultConsensusSchema.optional(),
  hypotheses: z.array(ResultHypothesisSchema).max(50).optional(), assessment: ResultAssessmentSchema.optional(),
  materialAnnotations: z.array(ResultMaterialAnnotationSchema).max(100).optional(),
  notebook: ResultNotebookSchema.optional(),
  questions: ResultQuestionsSchema.optional(), plan: ResultPlanSchema.optional(), figures: z.array(ResultFigureSchema).max(20).optional(),
}).superRefine((value, ctx) => {
  const required = { consensus: "consensus", hypothesis: "hypotheses", assessment: "assessment", questions: "questions", plan: "plan" } as const;
  if (value.kind !== "report" && value.kind !== "record" && !value[required[value.kind]]) ctx.addIssue({ code: "custom", message: "缺少对应成果字段", path: [required[value.kind]] });
  if (value.kind === "record") for (const key of ["claims", "consensus", "hypotheses", "assessment", "questions", "plan"] as const) {
    if (value[key] !== undefined) ctx.addIssue({ code: "custom", message: "研究记录只能保存记录与材料标注，成果或表单使用对应 kind", path: [key] });
  }
  if (value.kind === "hypothesis" && !value.hypotheses?.length) ctx.addIssue({ code: "custom", message: "至少保存一项判断", path: ["hypotheses"] });
  if (value.claims && new Set(value.claims.map(item => item.id)).size !== value.claims.length) ctx.addIssue({ code: "custom", message: "命题编号必须唯一", path: ["claims"] });
  if (value.materialAnnotations && new Set(value.materialAnnotations.map(item => item.materialId)).size !== value.materialAnnotations.length) ctx.addIssue({ code: "custom", message: "同一成果的材料标注编号必须唯一", path: ["materialAnnotations"] });
  if (value.figures && new Set(value.figures.map(item => item.materialId)).size !== value.figures.length) ctx.addIssue({ code: "custom", message: "图表材料编号必须唯一", path: ["figures"] });
});
export type SavedResearchResult = z.infer<typeof SavedResearchResultSchema>;

export function resultMaterialIds(result: SavedResearchResult): string[] {
  return [...new Set([...(result.notebook ? notebookMaterialIds(result.notebook) : []), ...(result.materialAnnotations ?? []).map(item => item.materialId), ...(result.claims ?? []).flatMap(item => item.evidenceIds), ...(result.consensus?.evidenceIds ?? []),
    ...(result.hypotheses ?? []).flatMap(item => [...item.evidenceIds, ...(item.counterEvidenceIds ?? []), ...(item.resolution?.evidenceIds ?? [])]),
    ...(result.assessment?.findings ?? []).flatMap(item => item.evidenceIds),
    ...(result.figures ?? []).flatMap(item => [item.materialId, ...(item.evidenceIds ?? []), ...(item.points ?? []).flatMap(point => point.evidenceIds)])])];
}
