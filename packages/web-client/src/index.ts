import { EventSourceParserStream } from "eventsource-parser/stream";
import { ApiErrorSchema, ChatSchema, WebEventSchema, type ApiErrorBody, type ApprovalView, type ChatInput, type ConnectionDraft, type CreateSessionInput,
  type DiscoveryInput, type DiscoveryResult, type ModelPreset, type MaterialDescription, type MaterialRead, type MaterialSearch, type MessageView,
  type Preferences, type PublicConnection, type OperationView, type ActivityView, type DiscussionState, type RunView, type SessionView, type ToolView, type VerificationResult, type WebEvent } from "@consensus/web-contracts";

import type { EvaluationAction, EvaluationHome, EvaluationItem, EvaluationResult, EvaluationReview, EvaluationRun, StartEvaluation } from "@consensus/web-contracts";
export * from "@consensus/web-contracts";
export class ApiError extends Error {
  constructor(readonly status: number, readonly body: ApiErrorBody) { super(body.message); this.name = "ApiError"; }
}
export class ProtocolError extends Error { constructor(message: string) { super(message); this.name = "ProtocolError"; } }
export interface ClientOptions {
  /** API 根地址，例如 https://api.example.com/api/v2 或同源 /api/v2。 */
  baseUrl: string;
  headers?: () => HeadersInit | Promise<HeadersInit>;
  credentials?: RequestCredentials;
  fetch?: typeof fetch;
}
export interface StreamOptions { signal?: AbortSignal; reconnect?: boolean; maxReconnects?: number }
async function errorResponse(response: Response): Promise<never> {
  const parsed = ApiErrorSchema.safeParse(await response.json().catch(() => null));
  throw new ApiError(response.status, parsed.success ? parsed.data : { code: "HTTP_ERROR", message: `接口返回 HTTP ${response.status}。`, requestId: "" });
}
/** 使用成熟解析器处理跨网络分片的 UTF-8、换行及 SSE 消息边界。 */
export async function* readEvents(response: Response): AsyncGenerator<WebEvent> {
  if (!response.ok) await errorResponse(response);
  if (!response.body || !response.headers.get("content-type")?.toLowerCase().startsWith("text/event-stream")) throw new ProtocolError("接口没有返回 SSE 事件流。");
  const reader = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream({ maxBufferSize: 1024 * 1024, onError: "terminate" })).getReader();
  try {
    while (true) {
      const next = await reader.read(); if (next.done) return;
      if (next.value.event !== "consensus") continue;
      let value: unknown;
      try { value = JSON.parse(next.value.data); } catch { throw new ProtocolError("SSE 消息不是有效的 JSON。"); }
      const event = WebEventSchema.safeParse(value);
      if (!event.success) throw new ProtocolError("服务端事件与 Web 契约版本不兼容。");
      yield event.data;
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
function delay(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal?.throwIfAborted();
    const abort = () => { clearTimeout(timer); reject(signal?.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}
const segment = encodeURIComponent;
export class ConsensusClient {
  private readonly transport: typeof fetch;
  constructor(private readonly options: ClientOptions) { this.transport = options.fetch ?? globalThis.fetch.bind(globalThis); }
  private async send(path: string, method: string, body?: unknown, signal?: AbortSignal, streaming = false) {
    const headers = new Headers(await this.options.headers?.());
    headers.set("Accept", streaming ? "text/event-stream" : "application/json");
    if (body !== undefined) headers.set("Content-Type", "application/json");
    return this.transport(this.options.baseUrl.replace(/\/$/, "") + path, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal,
      credentials: this.options.credentials ?? "same-origin", cache: "no-store", redirect: "error",
    });
  }
  private async json<T>(path: string, method = "GET", body?: unknown, signal?: AbortSignal): Promise<T> {
    const response = await this.send(path, method, body, signal);
    if (!response.ok) await errorResponse(response);
    return response.status === 204 ? undefined as T : await response.json() as T;
  }
  evaluations() { return this.json<EvaluationHome>("/evaluations"); }
  startEvaluation(input: StartEvaluation) { return this.json<EvaluationRun>("/evaluations", "POST", input); }
  controlEvaluation(id: string, action: EvaluationAction) { return this.json<EvaluationRun>("/evaluations/" + segment(id), "POST", { action }); }
  evaluationResult(subject: string, baseline: string, adjusted: boolean) {
    const query = new URLSearchParams({ baseline, adjusted: String(adjusted) });
    return this.json<EvaluationResult>("/evaluations/" + segment(subject) + "/result?" + query);
  }
  evaluationItem(subject: string, item: string) {
    return this.json<EvaluationItem>("/evaluations/" + segment(subject) + "/items/" + segment(item));
  }
  reviewEvaluation(subject: string, item: string, input: EvaluationReview) {
    return this.json<EvaluationItem>("/evaluations/" + segment(subject) + "/items/" + segment(item), "POST", input);
  }
  presets(signal?: AbortSignal) { return this.json<ModelPreset[]>("/models/presets", "GET", undefined, signal); }
  toolSettings(signal?: AbortSignal) { return this.json<import("@consensus/web-contracts").ResearchToolSettings>("/research-tools", "GET", undefined, signal); }
  saveToolSettings(input: import("@consensus/web-contracts").ResearchToolSettingsInput, signal?: AbortSignal) { return this.json<import("@consensus/web-contracts").ResearchToolSettings>("/research-tools", "PUT", input, signal); }
  connections(signal?: AbortSignal) { return this.json<PublicConnection[]>("/models/connections", "GET", undefined, signal); }
  setConnectionEnabled(id: string, input: { enabled: boolean; expectedUpdatedAt: string }, signal?: AbortSignal) { return this.json<PublicConnection>(`/models/connections/${encodeURIComponent(id)}/enabled`, "PATCH", input, signal); }
  autoStatus(signal?: AbortSignal) { return this.json<import("@consensus/web-contracts").AutoModelStatus>("/models/auto", "GET", undefined, signal); }
  defaultConnection(signal?: AbortSignal) { return this.json<{ connectionId: string | null }>("/models/default", "GET", undefined, signal); }
  setDefaultConnection(connectionId: string | null, signal?: AbortSignal) { return this.json<{ connectionId: string | null }>("/models/default", "PUT", { connectionId }, signal); }
  discover(input: DiscoveryInput, connectionId?: string, signal?: AbortSignal) { return this.json<DiscoveryResult>("/models/discover", "POST", { input, connectionId }, signal); }
  testConnection(draft: ConnectionDraft, connectionId?: string, signal?: AbortSignal) { return this.json<VerificationResult>("/models/test", "POST", { draft, connectionId }, signal); }
  createConnection(draft: ConnectionDraft, signal?: AbortSignal) { return this.json<PublicConnection>("/models/connections", "POST", draft, signal); }
  updateConnection(connectionId: string, draft: ConnectionDraft, expectedUpdatedAt: string, signal?: AbortSignal) { return this.json<PublicConnection>(`/models/connections/${segment(connectionId)}`, "PUT", { draft, expectedUpdatedAt }, signal); }
  deleteConnection(connectionId: string, signal?: AbortSignal) { return this.json<void>(`/models/connections/${segment(connectionId)}`, "DELETE", undefined, signal); }
  createSession(input: CreateSessionInput, signal?: AbortSignal) { return this.json<SessionView>("/sessions", "POST", input, signal); }
  startResearch(input: import("@consensus/web-contracts").StartResearchInput, signal?: AbortSignal) {
    return this.json<import("@consensus/web-contracts").StartedResearch>("/research", "POST", input, signal);
  }
  sessions(archived = false, offset = 0, signal?: AbortSignal, filter: { query?: string; status?: import("@consensus/web-contracts").SessionStatusFilter } = {}) {
    const query = new URLSearchParams({ archived: String(archived), offset: String(offset), query: filter.query ?? "", status: filter.status ?? "all" });
    return this.json<import("@consensus/web-contracts").SessionList>(`/sessions?${query}`, "GET", undefined, signal);
  }
  retryTitle(sessionId: string) { return this.json<{ scheduled: boolean }>(`/sessions/${segment(sessionId)}/title/retry`, "POST", {}); }
  sessionMetadata(sessionId: string) { return this.json<import("@consensus/web-contracts").SessionSummary>(`/sessions/${segment(sessionId)}/metadata`); }
  updateSession(sessionId: string, input: { title?: string; archived?: boolean }) { return this.json<import("@consensus/web-contracts").SessionSummary>(`/sessions/${segment(sessionId)}/metadata`, "PUT", input); }
  modelImports() { return this.json<import("@consensus/web-contracts").ModelImport[]>("/models/imports"); }
  importModel(id: string) { return this.json<PublicConnection>(`/models/imports/${segment(id)}`, "POST", {}); }
  legacyResearch(offset = 0) { return this.json<import("@consensus/web-contracts").Page<import("@consensus/web-contracts").LegacySummary>>(`/legacy/research?offset=${offset}`); }
  legacyDetail(id: string, offset = 0, kind?: string) { return this.json<import("@consensus/web-contracts").LegacyDetail>(`/legacy/research/${segment(id)}?offset=${offset}${kind ? `&kind=${segment(kind)}` : ""}`); }
  async exportLegacy(id: string, format: "json" | "csv") {
    const response = await this.send(`/legacy/research/${segment(id)}/export?format=${format}`, "GET");
    if (!response.ok) await errorResponse(response); return response.blob();
  }
  legacyEntity(taskId: string, id: string) { return this.json<import("@consensus/web-contracts").LegacyEntity>(`/legacy/research/${segment(taskId)}/entities/${segment(id)}`); }
  async legacyFigure(taskId: string, figureId: string) {
    const response = await this.send(`/legacy/research/${segment(taskId)}/figures/${segment(figureId)}`, "GET");
    if (!response.ok) await errorResponse(response);
    return response.blob();
  }
  session(sessionId: string, signal?: AbortSignal) { return this.json<SessionView>(`/sessions/${segment(sessionId)}`, "GET", undefined, signal); }
  messages(sessionId: string, signal?: AbortSignal) { return this.json<MessageView[]>(`/sessions/${segment(sessionId)}/messages`, "GET", undefined, signal); }
  results(sessionId: string) { return this.json<import("@consensus/web-contracts").ResearchResults>(`/sessions/${segment(sessionId)}/results`); }
  notebook(sessionId: string, signal?: AbortSignal) { return this.json<import("@consensus/web-contracts").ResearchNotebookState>(`/sessions/${segment(sessionId)}/notebook`, "GET", undefined, signal); }
  inputs(sessionId: string) { return this.json<import("@consensus/web-contracts").QueuedInput[]>(`/sessions/${segment(sessionId)}/inputs`); }
  submitInput(sessionId: string, input: import("@consensus/web-contracts").ResearchInput) { return this.json<import("@consensus/web-contracts").QueuedInput>(`/sessions/${segment(sessionId)}/inputs`, "POST", input); }
  changeInput(sessionId: string, inputId: string, action: "cancel" | "promote") { return this.json<import("@consensus/web-contracts").QueuedInput>(`/sessions/${segment(sessionId)}/inputs/${segment(inputId)}`, "PUT", { action }); }
  async exportResearch(sessionId: string, format: "markdown" | "json" | "csv", messageId?: string, documentId?: string) {
    const response = await this.send(`/sessions/${segment(sessionId)}/export?format=${format}${messageId ? `&messageId=${segment(messageId)}` : ""}${documentId ? `&documentId=${segment(documentId)}` : ""}`, "GET");
    if (!response.ok) await errorResponse(response); return response.blob();
  }
  preferences(signal?: AbortSignal) { return this.json<Preferences>("/preferences", "GET", undefined, signal); }
  savePreferences(input: Preferences, signal?: AbortSignal) { return this.json<Preferences>("/preferences", "PUT", input, signal); }
  approvals(sessionId: string, signal?: AbortSignal) { return this.json<ApprovalView[]>(`/sessions/${segment(sessionId)}/approvals`, "GET", undefined, signal); }
  decide(sessionId: string, approvalId: string, approved: boolean, grantedLimit?: number, signal?: AbortSignal) {
    return this.json<ApprovalView>(`/sessions/${segment(sessionId)}/approvals/${segment(approvalId)}`, "POST", { approved, grantedLimit }, signal);
  }
  cancel(sessionId: string, requestId: string, runId?: string, signal?: AbortSignal) { return this.json<SessionView>(`/sessions/${segment(sessionId)}/cancel`, "POST", { requestId, runId }, signal); }
  materials(sessionId: string, query: { query?: string; kind?: MaterialDescription["kind"]; offset?: number; limit?: number } = {}, signal?: AbortSignal) {
    const params = new URLSearchParams(); for (const [name, value] of Object.entries(query)) if (value !== undefined) params.set(name, String(value));
    return this.json<MaterialSearch>(`/sessions/${segment(sessionId)}/materials?${params}`, "GET", undefined, signal);
  }
  material(sessionId: string, materialId: string, startLine = 1, limit = 40, signal?: AbortSignal) {
    return this.json<MaterialRead>(`/sessions/${segment(sessionId)}/materials/${segment(materialId)}?startLine=${startLine}&limit=${limit}`, "GET", undefined, signal);
  }
  async download(sessionId: string, materialId: string, signal?: AbortSignal) {
    const response = await this.send(`/sessions/${segment(sessionId)}/materials/${segment(materialId)}/download`, "GET", undefined, signal);
    if (!response.ok) await errorResponse(response);
    return response.blob();
  }
  async materialText(sessionId: string, materialId: string, signal?: AbortSignal) {
    const response = await this.send(`/sessions/${segment(sessionId)}/materials/${segment(materialId)}/text`, "GET", undefined, signal);
    if (!response.ok) await errorResponse(response);
    return response.text();
  }
  chat(input: ChatInput, options: StreamOptions = {}) { const parsed = ChatSchema.parse(input); return this.stream(parsed.sessionId, parsed.requestId, "/chat", parsed, options); }
  resume(sessionId: string, input: { requestId: string; runId: string }, options: StreamOptions = {}) { return this.stream(sessionId, input.requestId, `/sessions/${segment(sessionId)}/resume`, input, options); }
  compact(sessionId: string, requestId: string, options: StreamOptions = {}) { return this.stream(sessionId, requestId, `/sessions/${segment(sessionId)}/compact`, { requestId }, options); }
  events(sessionId: string, requestId?: string, options: StreamOptions = {}) { return this.stream(sessionId, requestId, undefined, undefined, options); }
  private async *stream(sessionId: string, requestId: string | undefined, path: string | undefined, body: unknown, options: StreamOptions): AsyncGenerator<WebEvent> {
    let failures = 0, currentRequestId = requestId?.toLowerCase();
    const followed = new Set<string>(currentRequestId ? [currentRequestId] : []);
    let initial = path !== undefined;
    while (true) {
      options.signal?.throwIfAborted();
      const submitting = initial; initial = false;
      const eventsPath = `/sessions/${segment(sessionId)}/events` + (currentRequestId ? `?requestId=${segment(currentRequestId)}` : "");
      let handoff = false;
      try {
        const response = await this.send(submitting ? path! : eventsPath, submitting ? "POST" : "GET", submitting ? body : undefined, options.signal, true);
        for await (const event of readEvents(response)) {
          if (event.sessionId !== sessionId.toLowerCase() || (currentRequestId && event.requestId !== currentRequestId)) throw new ProtocolError("事件所属会话或请求不一致。");
          if (!currentRequestId && event.requestId) { currentRequestId = event.requestId; followed.add(currentRequestId); }
          if (event.body.type === "snapshot" && event.body.data.operation && event.body.data.operation.requestId !== event.requestId) throw new ProtocolError("操作所属请求与事件不一致。");
          yield event;
          if (event.body.type === "done") {
            const next = event.body.data.nextRequestId;
            if (!next) return;
            if (event.body.data.status !== "completed" || followed.has(next)) throw new ProtocolError("接续请求的终态或编号无效。");
            // 下一请求已经由服务端登记；断线后仍只读取该请求，不重新发送消息。
            currentRequestId = next; followed.add(next); failures = 0; handoff = true; break;
          }
        }
      } catch (error) {
        options.signal?.throwIfAborted();
        if (error instanceof ProtocolError || (error instanceof ApiError && (submitting || error.status < 500)) || !(error instanceof TypeError || error instanceof ApiError)) throw error;
      }
      if (handoff) continue;
      if (options.reconnect === false || failures >= (options.maxReconnects ?? 8)) throw new ProtocolError("事件连接中断，请重新连接会话查看状态。");
      // POST 只发送一次。后续请求读取快照，不会因重连再次启动研究。
      await delay(Math.min(15000, 250 * 2 ** failures++), options.signal);
    }
  }
}

/** 前端状态投影。收到快照时替换显示，实时增量按消息和内容块编号追加。 */
export class SessionProjection {
  messages: MessageView[] = []; tools: ToolView[] = []; approvals: ApprovalView[] = [];
  notices: Record<string, string> = {}; run: RunView | null = null;
  operation: OperationView | null = null; activity: ActivityView = {}; discussion?: DiscussionState; error?: ApiErrorBody;
  done?: Extract<WebEvent["body"], { type: "done" }>["data"];
  private streamId?: string; private sequence = -1;
  accept(event: WebEvent) {
    const { body } = event;
    if (body.type === "snapshot" && body.data.phase === "begin") {
      this.messages = []; this.tools = []; this.approvals = body.data.approvals ?? []; this.notices = { ...body.data.notices };
      this.operation = body.data.operation ? { ...body.data.operation } : null; this.activity = structuredClone(body.data.activity ?? {}); this.error = undefined;
      this.discussion = body.data.discussion ? structuredClone(body.data.discussion) : undefined;
      this.run = body.data.run ?? null; this.done = undefined; this.streamId = event.streamId; this.sequence = event.sequence;
    } else if (!event.snapshot) {
      if (event.streamId !== this.streamId || event.sequence <= this.sequence) return;
      this.sequence = event.sequence;
    }
    if (body.type === "message.start") {
      const message: MessageView = { id: body.data.messageId, role: body.data.role, blocks: [], finished: false };
      const index = this.messages.findIndex(value => value.id === message.id);
      if (index < 0) this.messages.push(message); else this.messages[index] = message;
    } else if (body.type === "message.delta") {
      const message = this.messages.find(value => value.id === body.data.messageId); if (!message) return;
      let block = message.blocks.find(value => value.index === body.data.contentIndex && value.channel === body.data.channel);
      if (!block) { block = { index: body.data.contentIndex, channel: body.data.channel, text: "" }; message.blocks.push(block); }
      block.text += body.data.delta;
    } else if (body.type === "message.end") {
      const message = this.messages.find(value => value.id === body.data.messageId); if (message) { message.finished = true; message.error = body.data.error; message.hasTools = body.data.hasTools; }
    } else if (body.type === "tool.start" || body.type === "tool.progress" || body.type === "tool.end") {
      const index = this.tools.findIndex(value => value.id === body.data.id), previous = this.tools[index];
      const { previewDelta, ...value } = body.data;
      const tool: ToolView = { ...value, preview: value.preview === undefined && body.type !== "tool.end" ? previous?.preview : value.preview };
      if (previewDelta) {
        const prior = !previewDelta.reset && previous?.preview ? previous.preview : { title: "", content: "" };
        tool.preview = { title: previewDelta.title ?? prior.title, content: (prior.content + previewDelta.delta).slice(0, 20000) };
      }
      if (index < 0) this.tools.push(tool); else this.tools[index] = tool;
    } else if (body.type === "approval") {
      const index = this.approvals.findIndex(value => value.id === body.data.id);
      if (index < 0) this.approvals.push(body.data); else this.approvals[index] = body.data;
    } else if (body.type === "notice") {
      if (body.data.message) this.notices[body.data.name] = body.data.message; else delete this.notices[body.data.name];
    } else if (body.type === "run") this.run = body.data;
    else if (body.type === "retry") {
      if (body.data.phase === "start") { this.clearPreviews(); this.activity.retry = { attempt: body.data.attempt, maxAttempts: body.data.maxAttempts, delayMs: body.data.delayMs }; }
      else { delete this.activity.retry; delete this.notices.rate_limit; }
    } else if (body.type === "compaction") {
      if (body.data.phase === "start") this.activity.compaction = { reason: body.data.reason };
      else delete this.activity.compaction;
    } else if (body.type === "alert") this.notices.rate_limit = "模型服务出现限流，请留意重试状态。";
    else if (body.type === "error") { this.error = body.data; this.clearPreviews(); }
    else if (body.type === "done") {
      this.clearPreviews(); this.discussion = body.data.discussion ? structuredClone(body.data.discussion) : this.discussion;
      this.done = body.data; this.run = body.data.run; this.error = body.data.error; this.activity = {}; delete this.notices.rate_limit;
      if (this.operation) this.operation = { ...this.operation, status: body.data.status };
    }
  }
  private clearPreviews() { this.tools = this.tools.map(tool => tool.preview ? { ...tool, preview: null } : tool); }
}
