import { z } from "zod";
import type { ResearchNotebookState, RunView } from "@consensus/web-contracts";
import type { ResearchWorkspace } from "../research/workspace.js";

const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" ? value as Record<string, unknown> : {};
const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
const SearchRecordSchema = z.object({ query: z.string(), provider: z.string(), results: z.array(z.object({ url: z.string(), title: z.string() })) });

/** 只统计当前分支已经保存的消息，单次运行的预算计数单独保留在 run 中。 */
function savedUsage(messages: unknown[]): ResearchNotebookState["usage"] {
  const usage: NonNullable<ResearchNotebookState["usage"]> = { scope: "saved_messages", toolCalls: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, modelUsage: {} };
  let requests = 0;
  for (const value of messages) {
    const message = record(value);
    if (message.role !== "assistant") continue;
    requests++;
    if (Array.isArray(message.content)) usage.toolCalls += message.content.filter(item => record(item).type === "toolCall").length;
    const tokens = record(message.usage);
    const model = [message.provider, message.model].filter(value => typeof value === "string" && value).join("/") || "未记录模型";
    const entry = Object.hasOwn(usage.modelUsage, model) ? usage.modelUsage[model]! : { modelRequests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    entry.modelRequests++;
    entry.inputTokens += count(tokens.input); entry.outputTokens += count(tokens.output);
    entry.cacheReadTokens += count(tokens.cacheRead); entry.cacheWriteTokens += count(tokens.cacheWrite);
    for (const field of ["input", "output", "cacheRead", "cacheWrite"] as const) usage.tokens[field]! += count(tokens[field]);
    const cost = count(record(tokens.cost).total);
    if (cost > 0) entry.costUsd = (entry.costUsd ?? 0) + cost;
    // model 名称来自模型服务；显式定义自有字段，避免特殊键名修改对象原型。
    Object.defineProperty(usage.modelUsage, model, { value: entry, enumerable: true, configurable: true, writable: true });
  }
  return requests ? usage : null;
}

/** 将现有材料和保存消息投影为旧研究记录界面需要的数据，不创建研究阶段或代理。 */
export function researchNotebook(sessionId: string, workspace: ResearchWorkspace, messages: unknown[], run: RunView | null): ResearchNotebookState {
  const state: ResearchNotebookState = { sessionId, version: 0, run, samplingPlans: [], work: null, propositions: [],
    investigations: [], sourceLinks: [], audits: [], calculations: [], searches: [], usage: savedUsage(messages) };
  const materials = workspace.exportRecoveryState().materials.map(item => workspace.get(item.id));
  const calculationMetadata = new Map<string, { unit?: string; period?: string }>();
  for (const note of materials.filter(item => item.kind === "note")) {
    const version = ++state.version, notebook = note.result?.notebook;
    const identity = { id: note.id, createdAt: note.createdAt };
    if (notebook?.sampling) state.samplingPlans.push({ ...notebook.sampling, ...identity, version });
    if (notebook?.coverage) state.work = { ...notebook.coverage, version, noteId: note.id };
    notebook?.propositions?.forEach((item, index) => state.propositions.push({ ...item, id: `${note.id}:proposition:${index}`, createdAt: note.createdAt }));
    notebook?.sourceLinks?.forEach((item, index) => state.sourceLinks.push({ ...item, id: `${note.id}:source-link:${index}`, createdAt: note.createdAt }));
    notebook?.claimAudits?.forEach((item, index) => state.audits.push({ ...item, id: `${note.id}:audit:${index}`, createdAt: note.createdAt, revision: version, assessmentId: note.id }));
    notebook?.investigations?.forEach((item, index) => state.investigations.push({ ...item, id: `${note.id}:investigation:${index}`, status: "saved", updatedAt: note.createdAt, figures: note.result?.figures ?? [] }));
    if (!notebook?.investigations?.length && !["questions", "plan", "record"].includes(note.result?.kind ?? "")) state.investigations.push({
      id: note.id, question: note.title, role: note.result?.kind === "report" ? "writer" : "investigator", findings: note.text, status: "saved", updatedAt: note.createdAt, figures: note.result?.figures ?? [] });
    for (const item of notebook?.calculations ?? []) calculationMetadata.set(item.materialId, { ...calculationMetadata.get(item.materialId), ...item });
  }
  for (const material of materials) {
    if (material.kind === "search") {
      // 原记录是 search_web 保存的 JSON；历史异常内容保留在材料查看，不假定检索成功。
      let parsed: ReturnType<typeof SearchRecordSchema.safeParse>;
      try { parsed = SearchRecordSchema.safeParse(JSON.parse(material.text)); } catch { continue; }
      if (parsed.success) state.searches.push({ ...parsed.data, id: material.id, createdAt: material.createdAt,
        sequence: state.searches.length + 1, status: "succeeded", purpose: workspace.describe(material).purpose });
    }
    if (material.kind === "calculation" && material.calculation) {
      const calculation = material.calculation, metadata = calculationMetadata.get(material.id);
      state.calculations.push({ id: material.id, createdAt: material.createdAt, title: material.title, code: calculation.code,
        execution: calculation.execution, logs: calculation.logs, error: calculation.error, evidenceIds: [...calculation.inputs],
        unit: metadata?.unit, period: metadata?.period, files: calculation.files.map(({ name, status, material_id, reason }) => ({ name, status, material_id, reason })),
        cleanup: calculation.cleanup, cleanupError: calculation.cleanupError });
    }
  }
  const calls = new Map<string, Record<string, unknown>>();
  for (const value of messages) {
    const message = record(value);
    if (message.role === "assistant" && Array.isArray(message.content)) for (const item of message.content.map(record)) {
      if (item.type === "toolCall" && item.name === "search_web" && typeof item.id === "string") calls.set(item.id, record(item.arguments));
    }
    if (message.role !== "toolResult" || message.toolName !== "search_web" || !message.isError || typeof message.toolCallId !== "string") continue;
    const call = calls.get(message.toolCallId), timestamp = message.timestamp;
    if (!call || typeof call.query !== "string" || typeof timestamp !== "number" || !Number.isFinite(new Date(timestamp).getTime())) continue;
    const error = Array.isArray(message.content) ? message.content.map(record).filter(item => item.type === "text" && typeof item.text === "string").map(item => item.text).join("\n").slice(0, 2000) : undefined;
    state.searches.push({ id: `failed:${message.toolCallId}`, createdAt: new Date(timestamp).toISOString(), sequence: 0,
      query: call.query, provider: typeof call.provider === "string" ? call.provider : "未记录", status: "failed", error, results: [] });
  }
  state.searches.sort((a, b) => a.createdAt.localeCompare(b.createdAt)).forEach((item, index) => { item.sequence = index + 1; });
  return state;
}
