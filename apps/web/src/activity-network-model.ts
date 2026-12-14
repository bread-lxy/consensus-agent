import type { DiscussionState, MessageView, ResearchDocument, ResearchSection, RunView, ToolView } from "@consensus/web-client";
import { isReport } from "./result-model";

// 原图只需要这些显示字段。Pi 的数据在此转换，原图的节点、坐标和交互保持原样。
export type NetworkStageStatus = "idle" | "queued" | "active" | "waiting" | "waiting_provider" | "completed" | "failed" | "cancelled";
export interface ResearchTask { id: string; phase: string; status: "queued" | "running" | "waiting_user" | "waiting_provider" | "completed" | "completed_with_gaps" | "failed" | "interrupted" | "cancelled" }
export interface ResearchEvent { id: string; type: string; data: Record<string, unknown> }
export interface WorkRun { id: string; startedAt: string; status: string; activity?: string }
export interface ConversationState { stage: string }
export const toolLabels: Record<string, string> = { search_web: "搜索公开资料", read_source: "读取原始来源", read_material: "读取研究材料", search_materials: "检索研究材料", view_pdf_page: "查看 PDF 原页", save_note: "保存研究笔记", save_report: "保存研究报告", present_discussion: "提出研究讨论", run_python: "执行研究计算" };
export const eventSummary = (event: ResearchEvent) => ({ label: String(event.data.label ?? event.type), detail: String(event.data.detail ?? "") });
export const operationKey = (event: ResearchEvent) => event.id;
export const operationStatus = (event: ResearchEvent, _runStatus?: string) => String(event.data.status ?? "completed");
export const projectOperations = (events: ResearchEvent[], run?: WorkRun) => run ? events.filter(event => event.data.runId === run.id) : events;
export const operationActivity = (events: ResearchEvent[], fallback: string) => ({ description: eventSummary(events.findLast(event => event.data.status === "running") ?? { id: "", type: "", data: { detail: fallback } }).detail || fallback });
export const phaseLabel = (phase: string) => ({ scope: "研究范围", evidence: "证据资料", consensus: "共识与分歧", hypotheses: "待验证判断", report: "报告与核查" }[phase] ?? phase);
function phaseOf(tool: ToolView, documents: ResearchDocument[] = []) {
  if (tool.name === "present_discussion") return "scope";
  if (tool.name === "save_report" || tool.name === "save_note" && tool.preview) return "report";
  if (tool.name !== "save_note" || !tool.result || tool.truncated) return "evidence";
  try {
    const result: unknown = JSON.parse(tool.result);
    const id = result && typeof result === "object" && "material_id" in result ? result.material_id : undefined;
    const document = documents.find(value => value.materialId === id);
    if (document && isReport(document) || document?.result?.kind === "assessment") return "report";
    if (document?.result?.kind === "consensus") return "consensus";
    if (document?.result?.kind === "hypothesis") return "hypotheses";
    if (document?.result?.kind === "questions" || document?.result?.kind === "plan") return "scope";
  } catch { /* 工具摘要可能不完整，已有材料仍按普通记录显示。 */ }
  return "evidence";
}
const stageStatus = (tools: ToolView[]): NetworkStageStatus => tools.some(tool => tool.status === "running") ? "active" : tools.some(tool => tool.status === "failed" || tool.status === "unknown") ? "failed" : tools.length ? "completed" : "idle";
export interface PiNetworkInput { sessionId: string; messages: MessageView[]; tools: ToolView[]; run?: RunView | null; busy: boolean; waiting: boolean; discussion?: DiscussionState; sections?: ResearchSection[]; documents?: ResearchDocument[] }
export function projectPiNetwork({ sessionId, messages, tools, run, busy, waiting, discussion, sections = [], documents }: PiNetworkInput) {
  const hasAnswer = documents?.some(isReport) ?? false;
  const hasQuestion = messages.some(message => message.role === "user");
  const runningTool = tools.findLast(tool => tool.status === "running");
  const status: ResearchTask["status"] = waiting ? "waiting_user" : busy ? "running" : run?.status ?? (hasAnswer || tools.length ? "completed" : "queued");
  const writingReport = tools.some(tool => tool.status === "running" && phaseOf(tool, documents) === "report");
  const phase = discussion?.pending ? discussion.pending.kind === "scope" ? "scope" : "hypotheses"
    : writingReport || (discussion?.phase === "verify" && hasAnswer) ? "report"
    : discussion ? ({ survey: "scope", evidence: "evidence", verify: "hypotheses", complete: "report" } as const)[discussion.phase]
    : runningTool ? phaseOf(runningTool, documents) : hasAnswer || hasQuestion && busy ? "report" : "scope";
  const activity = runningTool?.progress?.message ?? (runningTool ? toolLabels[runningTool.name] ?? runningTool.name : "正在生成研究回复");
  const task: ResearchTask = { id: sessionId, phase, status };
  const runs: WorkRun[] = run ? [{ ...run, activity }] : [];
  const events: ResearchEvent[] = tools.map(tool => ({ id: tool.id, type: "tool", data: {
    label: toolLabels[tool.name] ?? tool.name, detail: tool.progress?.message ?? tool.input?.query ?? tool.input?.url ?? tool.summary?.title ?? (tool.status === "failed" ? "工具执行失败，请查看详情" : tool.status === "unknown" ? "执行状态待确认" : tool.status === "running" ? "正在执行" : "执行记录已保存"),
    phase: phaseOf(tool, documents), status: tool.status === "unknown" ? "unconfirmed" : tool.status,
    ...(tool.status === "running" && run ? { runId: run.id } : {}),
  } }));
  // 没有对应内容时保留未开始状态，不根据旧引擎的阶段顺序推断研究已完成。
  const stageStatuses: NetworkStageStatus[] = [hasQuestion ? "completed" : "idle", stageStatus(tools.filter(tool => phaseOf(tool, documents) === "evidence")),
    documents?.some(document => Boolean(document.result?.consensus)) || sections.some(section => section.category === "consensus") ? "completed" : "idle", documents?.some(document => Boolean(document.result?.hypotheses?.length)) || sections.some(section => section.category === "hypotheses") ? "completed" : "idle",
    !discussion && busy && !runningTool ? waiting ? "waiting" : "active" : hasAnswer || documents?.some(document => Boolean(document.result?.assessment)) ? "completed" : "idle"];
  if ((discussion || writingReport) && busy && !waiting) stageStatuses[["scope", "evidence", "consensus", "hypotheses", "report"].indexOf(phase)] = "active";
  if (waiting) stageStatuses[discussion?.pending ? discussion.pending.kind === "scope" ? 0 : 3 : runningTool ? ["scope", "evidence", "consensus", "hypotheses", "report"].indexOf(phaseOf(runningTool, documents)) : 4] = "waiting";
  return { task, events, runs, stage: phase, stageStatuses };
}
