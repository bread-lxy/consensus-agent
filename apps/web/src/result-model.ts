import type { ResearchResults, ResearchDocument, MaterialDescription, ResultFigure } from "@consensus/web-client";
import { resultMaterialIds } from "@consensus/web-client";

export interface Evidence { id: string; title: string; publisher: string; url?: string; kind: string; directed?: boolean; sourceGroup?: string; publishedAt?: string; retrievedAt?: string; excerpt?: string }
export interface Claim { id: string; actor: string; subject: string; statement: string; stance: "supports" | "opposes" | "uncertain"; evidenceIds: string[]; quote: string; period?: string; metric?: string; value: number | null; unit?: string }
export interface ConsensusSnapshot { figures?: ResultFigure[]; id: string; createdAt: string; question: string; asOf: string; samplingRules: string; summary: string; limitations: string[]; evidenceIds: string[]; positions: { subject?: string; label: string; stance: Claim["stance"]; actors: string[]; claimIds: string[] }[] }
export interface Hypothesis { figures?: ResultFigure[]; id: string; title: string; statement: string; divergence: string; mechanism: string; prediction: string; falsifier: string; resolutionDate: string; probability: number | null; status: string; outcome?: string; evidenceIds: string[]; counterEvidenceIds: string[]; counterEvidenceSearch?: string; resolution?: { verdict: "confirmed" | "refuted" | "inconclusive"; evidenceIds: string[]; resolvedAt: string; quote: string } }
export interface Assessment { id: string; revision: number; createdAt: string; passed: boolean | null; rubricVersion: string; kind: "agent" | "independent"; dimensions: { key: string; label: string; score: number | null; reason: string }[]; findings: { code: string; severity: "info" | "warning" | "error"; message: string; evidenceIds: string[] }[]; criteria: string[]; suggestedActions: string[]; provenance?: { mode?: string; reviewerModel: string; isolated: boolean; contextHash: string } }
export interface ResearchBundle { task: { id: string; title: string; question: string; asOf: string; status: string; phase: string; updatedAt: string; reportMarkdown: string }; evidence: Evidence[]; claims: Claim[]; consensus: ConsensusSnapshot[]; hypotheses: Hypothesis[]; assessments: Assessment[]; criteria: { id: string; version: string; frozenAt: string; createdAt: string; criteria: { id: string; description: string; verification: string; required: boolean; evidenceIds?: string[] }[] }[] }
export type ResearchDelivery = { id: string; kind: keyof typeof artifactLabels; title: string; summary: string; version: number; createdAt: string; contentMarkdown: string; evidenceIds: string[] };
export interface ConversationState { deliveries: ResearchDelivery[] }
export const artifactLabels = { report: "研究报告", consensus: "主要观点与分歧", hypothesis: "待验证判断", assessment: "核查情况", note: "研究笔记" };
export const stanceLabels = { supports: "支持", opposes: "反对", uncertain: "尚不确定" };
export const hypothesisLabels: Record<string, string> = { candidate: "候选判断", supported: "已有支持", rejected: "已否定", pending: "待验证", resolved: "已验证", unknown: "未提供" };
export function formatDate(value: string | undefined, time = false) { return value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString("zh-CN", time ? undefined : { year: "numeric", month: "2-digit", day: "2-digit" }) : "未提供"; }
export function isReport(document: ResearchDocument) { return document.kind === "note" && document.result?.kind === "report"; }
export function evidenceRecord(material: MaterialDescription): Evidence { return { id: material.material_id, title: material.title, publisher: material.publisher ?? material.author ?? "", sourceGroup: material.source_group, directed: material.purpose === undefined ? undefined : material.purpose !== "sampling", url: material.url, kind: material.kind, publishedAt: material.published_at, retrievedAt: material.retrieved_at }; }

/** 旧组件只读取显示数据；Pi 记录是唯一来源，不推断未保存的立场、概率或评分。 */
export function projectResults(results: ResearchResults, title: string, current?: ResearchDocument) {
  const report = current && isReport(current) ? current : results.documents.findLast(isReport);
  const bundle: ResearchBundle = { task: { id: results.sessionId, title,
    question: results.messages.find(message => message.role === "user")?.blocks.map(block => block.text).join("\n") ?? title,
    asOf: results.context.informationCutoff ?? "", status: results.run?.status ?? "", phase: "", updatedAt: report?.createdAt ?? "", reportMarkdown: report?.markdown ?? "" },
    evidence: results.materials.filter(material => material.kind === "source" || material.kind === "search").map(evidenceRecord), claims: [], consensus: [], hypotheses: [], assessments: [], criteria: [] };
  for (const document of results.documents) {
    const result = document.result;
    if (!result) continue;
    const prefix = `${document.id}:`, date = document.createdAt ?? "";
    bundle.claims.push(...(result.claims ?? []).map(claim => ({ ...claim, id: prefix + claim.id, quote: claim.quote ?? "", value: claim.value ?? null })));
    if (result.consensus) bundle.consensus.push({ ...result.consensus, figures: result.figures ?? [], id: document.id, createdAt: date, asOf: result.consensus.asOf ?? results.context.informationCutoff ?? "", samplingRules: result.consensus.samplingRules ?? "未提供", limitations: result.consensus.limitations ?? [], positions: result.consensus.positions.map(position => ({ ...position, claimIds: position.claimIds.map(id => prefix + id) })) });
    bundle.hypotheses.push(...(result.hypotheses ?? []).map((item, index) => ({ ...item, figures: result.figures ?? [], id: prefix + index, divergence: item.divergence ?? "未提供", mechanism: item.mechanism ?? "未提供", prediction: item.prediction ?? "未提供", falsifier: item.falsifier ?? "未提供", resolutionDate: item.resolutionDate ?? "", probability: item.probability ?? null, status: item.status ?? "unknown", counterEvidenceIds: item.counterEvidenceIds ?? [] })));
    if (result.assessment) bundle.assessments.push({ ...result.assessment, id: document.id, revision: document.version ?? bundle.assessments.length + 1, createdAt: date, kind: "agent", passed: result.assessment.passed ?? null, rubricVersion: result.assessment.rubricVersion ?? "未提供" });
  }
  const conversation: ConversationState = { deliveries: results.documents.filter(document => document.role !== "response" && document.result?.kind !== "record" && (isReport(document) || document.result)).map(document => {
    const kind = document.result?.kind;
    return { id: document.id, kind: kind && kind in artifactLabels ? kind as keyof typeof artifactLabels : isReport(document) ? "report" : "note", title: document.title, summary: document.result?.summary ?? "", version: document.version ?? 1, createdAt: document.createdAt ?? "", contentMarkdown: document.markdown,
      evidenceIds: [...new Set([...(document.markdown.match(/\bm[1-9]\d*\b/g) ?? []), ...(document.result ? resultMaterialIds({ ...document.result, materialAnnotations: undefined }) : [])])].filter(id => results.materials.some(item => item.material_id === id)) };
  }) };
  return { bundle, conversation };
}
