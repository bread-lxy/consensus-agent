import { randomUUID } from "node:crypto";
import { ApprovalSchema, CalculationSchema, RunSchema, type ApiErrorBody, type ApprovalView, type ActivityView, type OperationView, type EventBody, type MessageView, type RunView, type ToolView, type WebEvent } from "@consensus/web-contracts";
import type { ResearchSessionEvent } from "../sessions/service.js";
import type { Operation } from "../sessions/types.js";

const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" ? value as Record<string, unknown> : {};
export function redactor(secrets: string[] = []) {
  return (value: string) => secrets.reduce((text, secret) => secret ? text.replaceAll(secret, "[redacted]") : text, value);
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

export function historyTools(messages: unknown[], operations: Operation[] = [], clean = redactor()): ToolView[] {
  const tools = new Map<string, ToolView>();
  const anchors = new Map<string, string>();
  messages.forEach((value, index) => {
    const message = record(value);
    if (message.role === "assistant" && Array.isArray(message.content)) for (const block of message.content.map(record)) {
      if (block.type === "toolCall" && typeof block.id === "string") anchors.set(block.id, `m${index}`);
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
  return [...tools.values()].map(tool => ({ ...tool, afterMessageId: anchors.get(tool.id) }));
}
function publicToolResult(id: string, name: string, value: unknown, failed: boolean, clean = redactor()): ToolView {
  const result = record(value), content = Array.isArray(result.content) ? result.content : [];
  const text = clean(content.map(record).filter(item => item.type === "text" && typeof item.text === "string").map(item => item.text).join("\n"));
  const calculation = CalculationSchema.safeParse(record(result.details).calculation);
  return { id, name, status: failed ? "failed" : "completed", result: text.slice(0, 16000), truncated: text.length > 16000,
    calculation: calculation.success ? calculation.data : undefined };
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
  private operation: OperationView | null;
  private activity: ActivityView = {};
  constructor(readonly sessionId: string, readonly requestId: string | null, private readonly clean = redactor(), private readonly costKnown = false, kind?: OperationView["kind"]) {
    this.operation = kind && requestId ? { requestId, kind, status: "active" } : null;
  }
  get state() { return structuredClone({ operation: this.operation, activity: this.activity, notices: this.notices }); }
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
    this.run = run; this.activity = {};
    if (this.operation) this.operation = { ...this.operation, status };
    if (error) this.emit({ type: "error", data: error });
    this.terminal = { type: "done", data: { status, run, error, nextRequestId } };
    this.emit(this.terminal);
    for (const queue of this.subscribers) queue.end();
    this.subscribers.clear();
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
      const message = publicMessage(event.message, `m${this.messageIndex++}`, this.clean);
      if (!message) return;
      message.finished = false; this.messages.set(message.id, message);
      if (message.role === "assistant") this.assistantId = message.id; else this.userId = message.id;
      for (const body of this.messageFrames(message)) this.emit(body);
    } else if (event.type === "message_update") {
      const delta = event.assistantMessageEvent;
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
        const usage = event.message.usage;
        this.emit({ type: "usage", data: { input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite,
          totalTokens: usage.totalTokens, cost: this.costKnown ? usage.cost.total : null } });
      }
    } else if (event.type === "tool_execution_start") {
      const tool: ToolView = { id: event.toolCallId, name: event.toolName, status: "running", afterMessageId: this.assistantId };
      this.tools.set(tool.id, tool); this.emit({ type: "tool.start", data: tool });
    } else if (event.type === "tool_execution_update") {
      const progress = record(record(event.partialResult).details).progress, p = record(progress);
      if (typeof p.phase !== "string" || typeof p.message !== "string") return;
      const tool: ToolView = { ...this.tools.get(event.toolCallId), id: event.toolCallId, name: event.toolName, status: "running", progress: { phase: p.phase, message: this.clean(p.message) } };
      this.tools.set(tool.id, tool); this.emit({ type: "tool.progress", data: tool });
    } else if (event.type === "tool_execution_end") {
      const tool: ToolView = { ...publicToolResult(event.toolCallId, event.toolName, event.result, event.isError, this.clean), durationMs: event.durationMs, afterMessageId: this.tools.get(event.toolCallId)?.afterMessageId };
      this.tools.set(tool.id, tool); this.emit({ type: "tool.end", data: tool });
    } else if (event.type === "auto_retry_start") {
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
