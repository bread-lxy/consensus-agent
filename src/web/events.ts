import { randomUUID } from "node:crypto";
import { ApprovalSchema, CalculationSchema, RunSchema, type ApiErrorBody, type ApprovalView, type ActivityView, type OperationView, type EventBody, type MessageView, type RunView, type ToolView, type ToolInput, type ToolSummary, type DiscussionState, type WebEvent } from "@consensus/web-contracts";
import type { ResearchSessionEvent } from "../sessions/service.js";
import type { Operation } from "../sessions/types.js";

const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" ? value as Record<string, unknown> : {};
type CleanText = ((value: string) => string) & { partial?: (value: string) => string };
export function redactor(secrets: string[] = []): CleanText {
  const clean = (value: string) => secrets.reduce((text, secret) => secret ? text.replaceAll(secret, "[redacted]") : text, value);
  // 草稿跨多个事件生成时，暂存可能属于密钥前缀的末尾，避免先显示半个密钥。
  return Object.assign(clean, { partial(value: string) {
    let withheld = 0;
    for (const secret of secrets) for (let size = Math.min(secret.length - 1, value.length); size > withheld; size--) {
      if (value.endsWith(secret.slice(0, size))) { withheld = size; break; }
    }
    return clean(withheld ? value.slice(0, -withheld) : value);
  } });
}
export function publicMessage(value: unknown, id: string, clean = redactor()): MessageView | undefined {
  const message = record(value);
  if (message.role !== "user" && message.role !== "assistant") return;
  const content = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
  const blocks: MessageView["blocks"] = [];
  if (Array.isArray(content)) content.forEach((item, index) => {
    const block = record(item);
    if (block.type === "text" && typeof block.text === "string") blocks.push({ index, channel: "text", text: clean(block.text) });
    if (block.type === "thinking" && typeof block.thinking === "string" && !block.redacted) blocks.push({ index, channel: "thinking", text: clean(block.thinking) });
  });
  return { id, role: message.role, blocks, finished: true, timestamp: typeof message.timestamp === "number" ? message.timestamp : undefined,
    hasTools: Array.isArray(content) && content.some(item => record(item).type === "toolCall"),
    ...(typeof message.errorMessage === "string" ? { error: clean(message.errorMessage) } : {}) };
}

const researchTools = new Set(["search_web", "read_source", "read_material", "search_materials", "save_note", "save_report", "run_python", "view_pdf_page"]);
const materialId = (value: unknown) => typeof value === "string" && /^m[1-9][0-9]*$/.test(value) ? value : undefined;
const positive = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
const displayText = (value: unknown, clean: CleanText, limit: number) => typeof value === "string" ? clean(value).slice(0, limit) : undefined;
function displayUrl(value: unknown, clean: CleanText) {
  if (typeof value !== "string" || value.length > 4096) return;
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return;
    for (const key of [...url.searchParams.keys()]) if (/(?:^|[-_])(?:api[-_]?key|access[-_]?key|token|auth|authorization|password|secret|signature)(?:$|[-_])/i.test(key)) url.searchParams.delete(key);
    return clean(url.href).slice(0, 4096);
  } catch { return; }
}
function publicToolInput(name: string, value: unknown, clean: CleanText): ToolInput | undefined {
  if (!researchTools.has(name)) return;
  const args = record(value), ids = Array.isArray(args.material_ids) ? args.material_ids : Array.isArray(args.references) ? args.references : [args.material_id];
  const materialIds = ids.map(materialId).filter((id): id is string => Boolean(id)).slice(0, 30);
  const input: ToolInput = {
    ...(["search_web", "search_materials"].includes(name) ? { query: displayText(args.query, clean, 1000) } : {}),
    ...(name === "search_web" ? { provider: displayText(args.provider, clean, 80), timeRange: displayText(args.time_range, clean, 40) } : {}),
    ...(name === "read_source" ? { url: displayUrl(args.url, clean) } : {}),
    ...(["save_note", "save_report", "run_python"].includes(name) ? { title: displayText(args.title, clean, 300) } : {}),
    ...(materialIds.length ? { materialIds } : {}),
    ...(name === "view_pdf_page" ? { page: positive(args.page) } : {}),
    ...(name === "read_material" ? { startLine: positive(args.start_line) } : {}),
    ...(["read_material", "search_materials", "search_web"].includes(name) ? { limit: positive(args.limit ?? args.max_results) } : {}),
  };
  return Object.values(input).some(value => value !== undefined) ? input : undefined;
}
function publicToolSummary(name: string, text: string, clean: CleanText): ToolSummary | undefined {
  if (!researchTools.has(name)) return;
  let payload: Record<string, unknown>;
  try { payload = record(JSON.parse(text)); } catch { return; }
  if (!Object.keys(payload).length) return;
  const rows = Array.isArray(payload.results) ? payload.results : Array.isArray(payload.matches) ? payload.matches : undefined;
  const total = typeof payload.total === "number" && Number.isSafeInteger(payload.total) && payload.total >= 0 ? payload.total : rows?.length;
  const lines = Array.isArray(payload.lines) ? payload.lines.map(record).flatMap(line => typeof line.text === "string" ? [line.text] : []) : [];
  return {
    materialId: materialId(payload.material_id ?? record(payload.calculation).material_id), title: displayText(payload.title, clean, 300), url: displayUrl(payload.url, clean),
    count: total, cached: typeof payload.cached === "boolean" ? payload.cached : undefined,
    excerpt: lines.length ? clean(lines.join("\n")).slice(0, 2000) : displayText(payload.output_preview, clean, 2000),
    items: rows?.slice(0, 20).map(value => { const item = record(value); return {
      title: displayText(item.title, clean, 300), url: displayUrl(item.url, clean), materialId: materialId(item.material_id), line: positive(item.line), page: positive(item.page),
      snippet: displayText(item.snippet ?? item.excerpt, clean, 1500), publishedAt: displayText(item.published_at_claimed ?? item.published_at, clean, 160),
    }; }),
    warnings: Array.isArray(payload.warnings) ? payload.warnings.filter((value): value is string => typeof value === "string").slice(0, 8).map(value => clean(value).slice(0, 1000)) : undefined,
  };
}
export function historyTools(messages: unknown[], operations: Operation[] = [], clean = redactor()): ToolView[] {
  const tools = new Map<string, ToolView>();
  const anchors = new Map<string, { messageId: string; input?: ToolInput }>();
  messages.forEach((value, index) => {
    const message = record(value);
    if (message.role === "assistant" && Array.isArray(message.content)) for (const block of message.content.map(record)) {
      if (block.type === "toolCall" && typeof block.id === "string") anchors.set(block.id, { messageId: `m${index}`, input: publicToolInput(String(block.name), block.arguments, clean) });
    }
  });
  for (const operation of operations) tools.set(operation.toolCallId, {
    id: operation.toolCallId, name: operation.toolName,
    status: operation.status === "succeeded" ? "completed" : operation.status === "started" ? "unknown" : operation.status,
    result: operation.error && clean(operation.error), durationMs: operation.endedAt ? Date.parse(operation.endedAt) - Date.parse(operation.startedAt) : undefined,
  });
  for (const value of messages) {
    const message = record(value);
    if (message.role !== "toolResult" || typeof message.toolCallId !== "string" || typeof message.toolName !== "string") continue;
    tools.set(message.toolCallId, { ...tools.get(message.toolCallId), ...publicToolResult(message.toolCallId, message.toolName, message, Boolean(message.isError), clean),
      durationMs: tools.get(message.toolCallId)?.durationMs });
  }
  return [...tools.values()].map(tool => ({ ...tool, afterMessageId: anchors.get(tool.id)?.messageId, input: anchors.get(tool.id)?.input }));
}
function publicToolResult(id: string, name: string, value: unknown, failed: boolean, clean = redactor()): ToolView {
  const result = record(value), content = Array.isArray(result.content) ? result.content : [];
  const raw = content.map(record).filter(item => item.type === "text" && typeof item.text === "string").map(item => item.text).join("\n"), text = clean(raw);
  const calculation = CalculationSchema.safeParse(record(result.details).calculation);
  const summary = calculation.success ? { ...calculation.data, error: displayText(calculation.data.error, clean, 6000), cleanup_error: displayText(calculation.data.cleanup_error, clean, 2000),
    output_files: calculation.data.output_files.map(file => ({ ...file, name: clean(file.name), reason: displayText(file.reason, clean, 2000) })) } : undefined;
  return { id, name, status: failed ? "failed" : "completed", result: text.slice(0, 16000), truncated: text.length > 16000,
    calculation: summary, summary: failed ? undefined : publicToolSummary(name, raw, clean), preview: null };
}

/** 每个连接独立限流；订阅回调只入队，不等待网络，慢连接不会拖慢 Agent。 */
export class EventQueue implements AsyncIterable<WebEvent> {
  private values: { event: WebEvent; bytes: number }[] = [];
  private bytes = 0;
  private ended = false;
  private wake?: () => void;
  constructor(private readonly overflow: () => void, readonly maxBytes = 1024 * 1024, readonly maxEvents = 1000) {}
  push(event: WebEvent) {
    if (this.ended) return;
    const bytes = Buffer.byteLength(JSON.stringify(event));
    if (this.values.length >= this.maxEvents || this.bytes + bytes > this.maxBytes) {
      this.close(); this.overflow(); return;
    }
    this.values.push({ event, bytes }); this.bytes += bytes; this.wake?.();
  }
  end() { this.ended = true; this.wake?.(); }
  close() { this.values = []; this.bytes = 0; this.end(); }
  async *[Symbol.asyncIterator]() {
    while (true) {
      const value = this.values.shift();
      if (value) { this.bytes -= value.bytes; yield value.event; continue; }
      if (this.ended) return;
      await new Promise<void>(resolve => { this.wake = resolve; }); this.wake = undefined;
    }
  }
}

export class RunStream {
  readonly streamId = randomUUID();
  private sequence = 0;
  private readonly subscribers = new Set<EventQueue>();
  private messages = new Map<string, MessageView>();
  private tools = new Map<string, ToolView>();
  private approvals = new Map<string, ApprovalView>();
  private notices: Record<string, string> = {};
  private messageIndex = 0;
  private assistantId?: string;
  private userId?: string;
  private terminal?: Extract<EventBody, { type: "done" }>;
  run: RunView | null = null;
  discussion?: DiscussionState;
  private readonly draftSlots = new Map<number, string>();
  private operation: OperationView | null;
  private activity: ActivityView = {};
  constructor(readonly sessionId: string, readonly requestId: string | null, private readonly clean = redactor(), private readonly costKnown = false, kind?: OperationView["kind"]) {
    this.operation = kind && requestId ? { requestId, kind, status: "active" } : null;
  }
  get state() { return structuredClone({ operation: this.operation, activity: this.activity, notices: this.notices, discussion: this.discussion }); }
  seed(messages: unknown[], run: RunView | null, approvals: ApprovalView[] = [], tools: ToolView[] = [], notices: Record<string, string> = {}) {
    for (const item of messages) {
      const message = publicMessage(item, `m${this.messageIndex++}`, this.clean);
      if (message) this.messages.set(message.id, message);
    }
    this.run = run ? RunSchema.parse(run) : null; this.notices = { ...notices };
    for (const approval of approvals) this.approvals.set(approval.id, ApprovalSchema.parse(approval));
    for (const tool of historyTools(messages, [], this.clean)) this.tools.set(tool.id, tool);
    for (const tool of tools) this.tools.set(tool.id, tool);
  }
  private wrap(body: EventBody, snapshot = false, sequence = this.sequence): WebEvent {
    return { version: 1, sessionId: this.sessionId, requestId: this.requestId, runId: this.run?.id ?? null, streamId: this.streamId, sequence, snapshot, body };
  }
  private emit(body: EventBody) {
    const event = this.wrap(body, false, ++this.sequence);
    for (const queue of this.subscribers) queue.push(event);
  }
  notice(name: string, message?: string) {
    if (message) this.notices[name] = message; else delete this.notices[name];
    this.emit({ type: "notice", data: { name, message } });
  }
  private *messageFrames(message: MessageView): Generator<EventBody> {
    yield { type: "message.start", data: { messageId: message.id, role: message.role } };
    // 快照也分块发送，长回答不会形成一个无法通过缓冲限制的巨大 SSE 消息。
    for (const block of message.blocks) for (let at = 0; at < block.text.length; at += 16000) {
      yield { type: "message.delta", data: { messageId: message.id, contentIndex: block.index, channel: block.channel, delta: block.text.slice(at, at + 16000) } };
    }
    if (message.finished) yield { type: "message.end", data: { messageId: message.id, error: message.error, hasTools: message.hasTools } };
  }
  subscribe(overflow: () => void) {
    const queue = new EventQueue(() => { this.subscribers.delete(queue); overflow(); });
    // 捕获快照和注册实时队列之间没有 await，后来的事件只会出现在队列中。
    const sequence = this.sequence, runId = this.run?.id ?? null, messages = [...this.messages.values()], tools = [...this.tools.values()];
    const begin: EventBody = { type: "snapshot", data: { phase: "begin", run: this.run, ...this.state, approvals: [...this.approvals.values()] } };
    const terminal = this.terminal;
    if (terminal) queue.end(); else this.subscribers.add(queue);
    const self = this;
    const frame = (body: EventBody) => ({ ...self.wrap(body, true, sequence), runId });
    function* snapshot() {
      yield frame(begin);
      for (const message of messages) for (const body of self.messageFrames(message)) yield frame(body);
      for (const tool of tools) yield frame({ type: "tool.end", data: tool });
      yield frame({ type: "snapshot", data: { phase: "end" } });
      if (terminal) yield frame(terminal);
    }
    return { snapshot: snapshot(), queue, close: () => { this.subscribers.delete(queue); queue.close(); } };
  }
  finish(status: "completed" | "failed" | "cancelled" | "interrupted", run: RunView | null, error?: ApiErrorBody, nextRequestId?: string) {
    if (this.terminal) return;
    this.clearPreviews(); this.run = run; this.activity = {};
    if (this.operation) this.operation = { ...this.operation, status };
    if (error) this.emit({ type: "error", data: error });
    this.terminal = { type: "done", data: { status, run, error, nextRequestId, discussion: this.discussion && structuredClone(this.discussion) } };
    this.emit(this.terminal);
    for (const queue of this.subscribers) queue.end();
    this.subscribers.clear();
  }
  private clearPreview(id: string) {
    const previous = this.tools.get(id); if (!previous?.preview) return;
    const tool: ToolView = { ...previous, status: "unknown", progress: undefined, preview: null };
    this.tools.set(id, tool); this.emit({ type: "tool.progress", data: tool });
  }
  private clearPreviews() { for (const id of this.tools.keys()) this.clearPreview(id); this.draftSlots.clear(); }
  private publicPreview(value: unknown, contentIndex: number, complete = false) {
    const call = record(value), args = record(call.arguments), priorId = this.draftSlots.get(contentIndex);
    // 只显示明确面向用户的两个正文字段。选项、计划和材料编号须经完整校验才能交互。
    const discussing = call.name === "present_discussion";
    const body = discussing ? args.summary : args.content;
    const valid = call.type === "toolCall" && typeof call.id === "string" && !call.argumentsError &&
      (discussing || call.name === "save_report" || (call.name === "save_note" && record(args.result).kind === "report"));
    if (priorId && (!valid || priorId !== call.id || typeof body !== "string")) { this.clearPreview(priorId); this.draftSlots.delete(contentIndex); }
    if (!valid || typeof body !== "string") return;
    const id = call.id as string, name = call.name as string;
    const clean = complete ? this.clean : this.clean.partial ?? this.clean;
    const title = discussing ? "讨论摘要" : clean(typeof args.title === "string" ? args.title : "").slice(0, 300);
    const content = clean(body).slice(0, discussing ? 4000 : 20000);
    const previous = this.tools.get(id), before = previous?.preview;
    this.draftSlots.set(contentIndex, id);
    if (before?.content === content && before.title === title) return;
    const tool: ToolView = { id, name, status: "running", afterMessageId: this.assistantId, input: publicToolInput(name, args, clean),
      progress: discussing ? { phase: "discussing", message: "正在整理讨论内容" } : { phase: "writing", message: "正在撰写研究报告" }, preview: { title, content } };
    this.tools.set(id, tool);
    // 队列只接收新增正文；完整草稿留在当前状态供重连快照使用。
    const reset = !before || !content.startsWith(before.content), delta = reset ? content : content.slice(before.content.length);
    const { preview: _preview, ...frame } = tool;
    for (let at = 0; at < Math.max(1, delta.length); at += 4000) this.emit({ type: "tool.progress", data: {
      ...frame, previewDelta: { title, delta: delta.slice(at, at + 4000), ...(at === 0 ? { reset } : {}) },
    } });
  }
  observe(value: ResearchSessionEvent) {
    if (this.terminal) return;
    if (value.type === "run") { this.run = RunSchema.parse(value.run); this.emit({ type: "run", data: this.run }); return; }
    if (value.type === "approval") {
      const approval = ApprovalSchema.parse(value.approval); this.approvals.set(approval.id, approval);
      this.emit({ type: "approval", data: approval }); return;
    }
    if (value.type === "notice") { this.notice(value.name, value.message && this.clean(value.message)); return; }
    if (value.type === "alert") { this.emit({ type: "alert", data: { code: value.code, connectionId: value.connectionId } }); return; }
    if (value.type !== "pi") return;
    const event = value.event;
    if (event.type === "message_start") {
      if (event.message.role === "assistant") this.clearPreviews();
      const message = publicMessage(event.message, `m${this.messageIndex++}`, this.clean);
      if (!message) return;
      message.finished = false; this.messages.set(message.id, message);
      if (message.role === "assistant") this.assistantId = message.id; else this.userId = message.id;
      for (const body of this.messageFrames(message)) this.emit(body);
    } else if (event.type === "message_update") {
      const delta = event.assistantMessageEvent;
      if (delta.type === "toolcall_start" || delta.type === "toolcall_delta" || delta.type === "toolcall_end") {
        this.publicPreview(delta.type === "toolcall_end" ? delta.toolCall : delta.partial.content[delta.contentIndex], delta.contentIndex, delta.type === "toolcall_end"); return;
      }
      if (delta.type === "error") { this.clearPreviews(); return; }
      if ((delta.type !== "text_delta" && delta.type !== "thinking_delta") || !this.assistantId) return;
      const content = delta.partial.content[delta.contentIndex];
      if (delta.type === "thinking_delta" && content?.type === "thinking" && content.redacted) return;
      const message = this.messages.get(this.assistantId)!;
      const channel = delta.type === "text_delta" ? "text" : "thinking", text = this.clean(delta.delta);
      const blocks = message.blocks.map(block => ({ ...block }));
      let block = blocks.find(item => item.index === delta.contentIndex && item.channel === channel);
      if (!block) { block = { index: delta.contentIndex, channel, text: "" }; blocks.push(block); }
      block.text += text;
      this.messages.set(message.id, { ...message, blocks });
      this.emit({ type: "message.delta", data: { messageId: message.id, contentIndex: delta.contentIndex, channel, delta: text } });
    } else if (event.type === "message_end") {
      const id = event.message.role === "assistant" ? this.assistantId : event.message.role === "user" ? this.userId : undefined;
      if (!id) return;
      const message = publicMessage(event.message, id, this.clean)!;
      const previous = this.messages.get(id);
      this.messages.set(id, message);
      if (JSON.stringify(previous?.blocks) !== JSON.stringify(message.blocks)) {
        for (const body of this.messageFrames(message)) this.emit(body);
      } else this.emit({ type: "message.end", data: { messageId: id, error: message.error, hasTools: message.hasTools } });
      if (event.message.role === "assistant") {
        if (["error", "aborted", "length"].includes(event.message.stopReason)) this.clearPreviews();
        else {
          for (const [index, id] of this.draftSlots) {
            const call = event.message.content[index]; if (call?.type !== "toolCall" || call.id !== id) this.clearPreview(id);
          }
          event.message.content.forEach((call, index) => { if (call.type === "toolCall") this.publicPreview(call, index, true); });
        }
        const usage = event.message.usage;
        this.emit({ type: "usage", data: { input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite,
          totalTokens: usage.totalTokens, cost: this.costKnown ? usage.cost.total : null } });
      }
    } else if (event.type === "tool_execution_start") {
      const previous = this.tools.get(event.toolCallId);
      const tool: ToolView = { id: event.toolCallId, name: event.toolName, status: "running", afterMessageId: this.assistantId,
        input: publicToolInput(event.toolName, event.args, this.clean), preview: previous?.preview };
      this.tools.set(tool.id, tool); const { preview: _preview, ...frame } = tool; this.emit({ type: "tool.start", data: frame });
    } else if (event.type === "tool_execution_update") {
      const progress = record(record(event.partialResult).details).progress, p = record(progress);
      if (typeof p.phase !== "string" || typeof p.message !== "string") return;
      const tool: ToolView = { ...this.tools.get(event.toolCallId), id: event.toolCallId, name: event.toolName, status: "running", progress: { phase: p.phase, message: this.clean(p.message) } };
      this.tools.set(tool.id, tool); const { preview: _preview, ...frame } = tool; this.emit({ type: "tool.progress", data: frame });
    } else if (event.type === "tool_execution_end") {
      const tool: ToolView = { ...publicToolResult(event.toolCallId, event.toolName, event.result, event.isError, this.clean), durationMs: event.durationMs, afterMessageId: this.tools.get(event.toolCallId)?.afterMessageId, input: this.tools.get(event.toolCallId)?.input };
      this.tools.set(tool.id, tool); this.emit({ type: "tool.end", data: tool });
    } else if (event.type === "auto_retry_start") {
      this.clearPreviews();
      this.activity.retry = { attempt: event.attempt, maxAttempts: event.maxAttempts, delayMs: event.delayMs };
      this.emit({ type: "retry", data: { phase: "start", attempt: event.attempt, maxAttempts: event.maxAttempts, delayMs: event.delayMs } });
    } else if (event.type === "auto_retry_end") {
      delete this.activity.retry;
      this.emit({ type: "retry", data: { phase: "end", attempt: event.attempt, success: event.success } });
    } else if (event.type === "compaction_start") {
      this.activity.compaction = { reason: event.reason };
      if (event.reason !== "manual" && this.notices[`compaction_error:${event.reason}`]) this.notice(`compaction_error:${event.reason}`);
      this.emit({ type: "compaction", data: { phase: "start", reason: event.reason } });
    } else if (event.type === "compaction_end") {
      delete this.activity.compaction;
      const errorMessage = event.errorMessage ? this.clean(event.errorMessage).slice(0, 4000) : undefined;
      const hasResult = event.result !== undefined;
      if (event.reason !== "manual") {
        const name = `compaction_error:${event.reason}`;
        if (errorMessage) this.notice(name, `自动压缩未完成：${errorMessage}`);
        else if (hasResult && !event.aborted && this.notices[name]) this.notice(name);
      }
      this.emit({ type: "compaction", data: { phase: "end", reason: event.reason, aborted: event.aborted, willRetry: event.willRetry, errorMessage, hasResult } });
    }
  }
}
