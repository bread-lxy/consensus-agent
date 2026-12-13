import { z } from "zod";
import type { RunView } from "./index.js";
const text = z.string().max(12000), short = z.string().trim().min(1).max(300);
const id = z.string().regex(/^m[1-9]\d*$/), ids = z.array(id).max(60), texts = z.array(text).max(60);
export const NotebookLocationSchema = z.strictObject({ materialId: id, quote: text.trim().min(1), startLine: z.number().int().positive(), endLine: z.number().int().positive().optional(),
  page: z.number().int().positive().optional(), table: short.optional() }).refine(value => value.endLine === undefined || value.endLine >= value.startLine, "引用结束行不能早于起始行");
export const ResultNotebookSchema = z.strictObject({
  sampling: z.strictObject({ objective: text, propositions: texts, actorTypes: texts, regions: texts, period: text,
    sourceTypes: texts, inclusionRules: texts, exclusionRules: texts, changeReason: text.optional() }).optional(),
  coverage: z.strictObject({ summary: text, coverage: z.array(z.strictObject({ dimension: short, item: short,
    status: z.enum(["covered", "partial", "missing"]), evidenceIds: ids, searchIds: ids, note: text })).max(100),
    unresolved: texts, contradictions: texts, rejectedHypotheses: texts, nextActions: texts }).optional(),
  propositions: z.array(z.strictObject({ label: short, scope: z.strictObject({ entity: text.optional(), metric: text.optional(),
    geography: text.optional(), period: text.optional(), direction: text.optional() }) })).max(100).optional(),
  investigations: z.array(z.strictObject({ question: text.trim().min(1), scope: text.optional(), role: z.enum(["investigator", "writer"]).optional(),
    findings: z.union([text, z.strictObject({ summary: text, findings: z.array(z.strictObject({ statement: text, evidenceIds: ids,
      passage: text.optional() })).max(100), searchIds: ids, gaps: texts })]) })).max(60).optional(),
  sourceLinks: z.array(z.strictObject({ evidenceId: id, originalEvidenceId: id, relationship: z.enum(["reprint", "quotes"]), proofQuote: text, basis: text })).max(100).optional(),
  claimAudits: z.array(z.strictObject({ statement: text.trim().min(1), verdict: z.enum(["supported", "insufficient", "contradicted", "uncertain"]),
    reason: text, evidenceLocations: z.array(NotebookLocationSchema).max(60) })).max(100).optional(),
  calculations: z.array(z.strictObject({ materialId: id, unit: short.optional(), period: short.optional() })).max(60).optional(),
});
export type ResultNotebook = z.infer<typeof ResultNotebookSchema>;
export type NotebookLocation = z.infer<typeof NotebookLocationSchema>;
type RecordIdentity = { id: string; createdAt: string };
export type NotebookAudit = NonNullable<ResultNotebook["claimAudits"]>[number] & RecordIdentity & { revision: number; assessmentId: string };
export interface NotebookCalculation extends RecordIdentity {
  title: string; code: string; execution: string; logs: string; error?: string; evidenceIds: string[]; unit?: string; period?: string;
  files: { name: string; status: string; material_id?: string; reason?: string }[]; cleanup: string; cleanupError?: string;
}
/** run 只指最近一次运行；usage 只统计保存的当前分支消息。 */
export interface ResearchNotebookState {
  sessionId: string; version: number; run: RunView | null;
  samplingPlans: (NonNullable<ResultNotebook["sampling"]> & RecordIdentity & { version: number })[];
  work: (NonNullable<ResultNotebook["coverage"]> & { version: number; noteId: string }) | null;
  propositions: (NonNullable<ResultNotebook["propositions"]>[number] & RecordIdentity)[];
  investigations: (NonNullable<ResultNotebook["investigations"]>[number] & { id: string; status: "saved"; updatedAt: string; error?: string; figures?: import("./research-results.js").ResultFigure[] })[];
  sourceLinks: (NonNullable<ResultNotebook["sourceLinks"]>[number] & RecordIdentity)[];
  audits: NotebookAudit[]; calculations: NotebookCalculation[];
  searches: (RecordIdentity & { sequence: number; provider: string; query: string; purpose?: "sampling" | "directed" | "counter_evidence";
    status: "succeeded" | "failed"; error?: string; results: { url: string; title: string }[] })[];
  usage: null | { scope: "saved_messages"; toolCalls: number; tokens: Record<string, number>;
    modelUsage: Record<string, { modelRequests: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; costUsd?: number }> };
}
export function notebookMaterialIds(value: ResultNotebook): string[] {
  return [...new Set([...(value.coverage?.coverage ?? []).flatMap(item => [...item.evidenceIds, ...item.searchIds]),
    ...(value.investigations ?? []).flatMap(item => typeof item.findings === "string" ? [] : [...item.findings.searchIds, ...item.findings.findings.flatMap(finding => finding.evidenceIds)]),
    ...(value.sourceLinks ?? []).flatMap(item => [item.evidenceId, item.originalEvidenceId]),
    ...(value.claimAudits ?? []).flatMap(item => item.evidenceLocations.map(location => location.materialId)),
    ...(value.calculations ?? []).map(item => item.materialId)])];
}
/** 引用原文必须能在保存的行范围中找到。 */
export function validateNotebookReferences(value: ResultNotebook, get: (id: string) => { kind: string; lines: { text: string; page?: number }[] }): void {
  const normalize = (text: string) => text.replace(/\s+/gu, "");
  for (const id of notebookMaterialIds(value)) get(id);
  for (const item of value.calculations ?? []) if (get(item.materialId).kind !== "calculation") throw new Error("计算标注必须引用已保存的计算记录");
  for (const id of [...(value.coverage?.coverage ?? []).flatMap(item => item.searchIds), ...(value.investigations ?? []).flatMap(item => typeof item.findings === "string" ? [] : item.findings.searchIds)]) {
    if (get(id).kind !== "search") throw new Error("检索引用必须对应已保存的检索记录");
  }
  for (const item of value.claimAudits ?? []) for (const location of item.evidenceLocations) {
    const rows = get(location.materialId).lines.map((line, index) => ({ ...line, line: index + 1 })).filter(line => line.line >= location.startLine && line.line <= (location.endLine ?? location.startLine));
    if (!rows.length || rows[0]!.line !== location.startLine || rows.at(-1)!.line !== (location.endLine ?? location.startLine)
      || (location.page !== undefined && !rows.some(line => line.page === location.page))
      || !normalize(rows.map(line => line.text).join("\n")).includes(normalize(location.quote))) throw new Error("核查引文与材料行号或页码不一致");
  }
}
