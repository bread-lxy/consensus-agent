import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import PQueue from "p-queue";
import { SessionManager, type AgentSession, type AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { createSession } from "../agent.js";
import type { UserPreferences } from "../extensions/request-context.js";
import type { NetworkDependencies, ModelRequestEvent } from "../models/runtime.js";
import type { ResolvedConnection } from "../models/types.js";
import { ModelError } from "../models/errors.js";
import type { ResearchContext } from "../prompts.js";
import type { FileScope, FileStore } from "../research/file-store.js";
import { researchLimitsSchema } from "../research/limits.js";
import { ResearchState } from "../research/state.js";
import { parseResearchConfig, type ResearchConfig } from "../research/config.js";
import type { ResearchDependencies } from "../tools/index.js";
import type { ResearchDialogue } from "./dialogue.js";
import { Approvals } from "./approvals.js";
import { AuditWriter, auditValue } from "./audit.js";
import { RunControl, validateLimits, type ToolPolicy } from "./control.js";
import { SessionError, type Approval, type Checkpoint, type Operation, type RunLimits, type RunState, type SessionLease, type SessionStore, type StoredSession } from "./types.js";

export type ResearchSessionEvent =
  | { type: "pi"; event: AgentSessionEvent }
  | { type: "approval"; approval: Approval }
  | { type: "notice"; name: string; message?: string }
  | { type: "model_request"; event: ModelRequestEvent }
  | { type: "alert"; code: string; connectionId: string; runId?: string }
  | { type: "run"; run: RunState };
export interface ResearchSessionOptions {
  store: SessionStore; files: FileStore; research?: ResearchConfig;
  resolveResearch?: (ownerId: string) => Promise<ResearchConfig>;
  network?: NetworkDependencies; researchDependencies?: Omit<ResearchDependencies, "state" | "execution">;
  policy?: ToolPolicy; approvalTimeoutMs?: number; auditCapacity?: number; auditRetryMs?: number; maxOpenSessions?: number;
}
const cwd = fileURLToPath(new URL("../../", import.meta.url));

/** 服务管理应用状态，模型循环、重试和压缩仍由公开的 AgentSession API 执行。 */
export class ResearchSessionService {
  private readonly openSessions = new Map<string, Promise<ResearchSession>>();
  readonly options: ResearchSessionOptions;
  constructor(options: ResearchSessionOptions) {
    if (!Number.isSafeInteger(options.maxOpenSessions ?? 10) || (options.maxOpenSessions ?? 10) < 1) throw new Error("服务实例的会话容量必须为正整数。");
    this.options = { ...options, research: parseResearchConfig(options.research) };
  }
  async create(selected: ResolvedConnection, researchContext: ResearchContext = {}) {
    const scope = { ownerId: selected.connection.ownerId, sessionId: randomUUID() };
    await this.options.store.create({ scope, limits: researchLimitsSchema.parse(this.options.research?.limits ?? {}), researchContext: structuredClone(researchContext) });
    return this.open(selected, scope.sessionId);
  }
  open(selected: ResolvedConnection, sessionId: string, dialogue?: ResearchDialogue): Promise<ResearchSession> {
    const scope = { ownerId: selected.connection.ownerId, sessionId }, key = JSON.stringify(scope);
    let pending = this.openSessions.get(key);
    if (!pending) {
      if (this.openSessions.size >= (this.options.maxOpenSessions ?? 10)) return Promise.reject(new SessionError("SESSION_CAPACITY_REACHED", "服务实例的会话容量已满，请关闭空闲会话或稍后重试。"));
      pending = ResearchSession.open(selected, scope, dialogue ? { ...this.options, researchDependencies: { ...this.options.researchDependencies, dialogue } } : this.options, () => { this.openSessions.delete(key); });
      this.openSessions.set(key, pending);
      void pending.catch(() => { this.openSessions.delete(key); });
    }
    return pending;
  }
  async setPreferences(ownerId: string, preferences: UserPreferences) {
    const parsed: UserPreferences = {};
    for (const key of ["language", "detail", "format"] as const) {
      const value = preferences[key];
      if (value !== undefined && (typeof value !== "string" || value.length > 500)) throw new SessionError("PREFERENCES_INVALID", "每项表达偏好应为不超过 500 字符的文本。");
      if (value?.trim()) parsed[key] = value.trim();
    }
    await this.options.store.setPreferences(ownerId, parsed);
  }
  async close() { await Promise.allSettled([...this.openSessions.values()].map(async pending => (await pending).close())); }
}

export class ResearchSession {
  session!: AgentSession;
  readonly state: ResearchState;
  private readonly writes = new PQueue({ concurrency: 1 });
  private readonly checkpoints = new PQueue({ concurrency: 1 });
  private checkpointKey?: string;
  private readonly listeners = new Set<(event: ResearchSessionEvent) => void | Promise<void>>();
  private readonly notices = new Map<string, string>();
  private readonly audit: AuditWriter;
  private readonly secrets: string[];
  private readonly approvals: Approvals;
  private readonly operations = new Map<string, Operation>();
  private preferences: UserPreferences = {};
  private control?: RunControl;
  private runAbort?: AbortController;
  private currentRun?: RunState;
  private previousRun?: RunState;
  private unsubscribe?: () => void;
  private closing?: Promise<void>;
  private active?: Promise<RunState>;
  private closed = false;
  private alerted = false;
  private manualCompaction = false;
  private recoveryBinding?: string;
  private lastProgress = new Map<string, number>();

  private constructor(private readonly selected: ResolvedConnection, readonly scope: FileScope,
    private readonly stored: StoredSession, private readonly lease: SessionLease, private readonly options: ResearchSessionOptions,
    private readonly onClosed: () => void) {
    this.secrets = [selected.apiKey, ...[options.research?.search, ...(options.research?.searchAlternatives ?? [])].flatMap(item => item && item.provider !== "searxng" ? [item.apiKey] : []),
      ...(options.research?.reader?.firecrawlApiKey ? [options.research.reader.firecrawlApiKey] : [])];
    this.audit = new AuditWriter(records => options.store.audit(scope, records), message => this.notice("audit", message),
      { capacity: options.auditCapacity, retryMs: options.auditRetryMs, secrets: this.secrets });
    this.approvals = new Approvals(options.store, scope, lease.token, approval => {
      this.emit({ type: "approval", approval }); this.audit.enqueue("approval", approval, this.currentRun?.id);
    }, options.approvalTimeoutMs);
    this.state = new ResearchState(options.files, (_scope, snapshot) => this.write(() => options.store.workspace(scope, lease.token, snapshot)));
  }
  static async open(selected: ResolvedConnection, scope: FileScope, options: ResearchSessionOptions, onClosed: () => void) {
    const lease = await options.store.acquire(scope);
    let instance: ResearchSession | undefined;
    try {
      const stored = await options.store.load(scope);
      if (!stored) throw new SessionError("SESSION_NOT_FOUND", "研究会话不存在或不属于当前用户。");
      const research = options.resolveResearch ? parseResearchConfig(await options.resolveResearch(scope.ownerId)) : options.research;
      instance = new ResearchSession(selected, scope, stored, lease, { ...options, research }, onClosed);
      await instance.initialize();
      return instance;
    } catch (error) {
      instance?.session?.dispose(); await instance?.audit.close(50); await lease.release(); throw error;
    }
  }
  private async initialize() {
    const { stored, scope, options } = this;
    const snapshot = stored.workspace ?? stored.checkpoint?.workspace;
    if (snapshot) this.state.restoreState(scope, snapshot, stored.limits);
    this.state.workspace(scope, stored.limits);
    const unknownCalls = new Set(snapshot?.materials.filter(item => item.calculation?.execution === "unknown").map(item => item.calculation!.toolCallId));
    for (const operation of await options.store.operations(scope)) {
      if (operation.status === "started") {
        operation.status = "unknown";
        await options.store.operation(scope, this.lease.token, operation);
      }
      if (operation.status === "unknown" && operation.toolName === "run_python") {
        const record = snapshot?.materials.find(item => item.calculation?.toolCallId === operation.toolCallId)?.calculation;
        if (!record || record.execution === "unknown") unknownCalls.add(operation.toolCallId);
      }
      this.operations.set(operation.id, operation);
    }
    const approvals = await options.store.approvals(scope);
    if (unknownCalls.size) {
      const binding = createHash("sha256").update(JSON.stringify([...unknownCalls].sort())).digest("hex");
      if (!approvals.some(approval => approval.kind === "recovery" && approval.binding === binding && approval.status === "approved")) this.recoveryBinding = binding;
    }
    for (const approval of approvals) if (approval.status === "pending") await options.store.decide(scope, approval.id, "cancelled");
    this.previousRun = stored.run;
    if (stored.run) options.researchDependencies?.dialogue?.recover(this.operations.values(), stored.run.id);
    if (this.previousRun?.status === "running") {
      this.previousRun = { ...this.previousRun, status: "interrupted", reason: "服务进程中断，已恢复最近保存的状态。" };
      await options.store.run(scope, this.lease.token, this.previousRun);
    }
    this.preferences = await options.store.getPreferences(scope.ownerId);
    const checkpoint = stored.checkpoint;
    if (checkpoint && (checkpoint.version !== 1 || checkpoint.entries[0]?.type !== "session" || checkpoint.entries[0].id !== scope.sessionId)) throw new SessionError("CHECKPOINT_INVALID", "保存的 Pi 会话标识无效。");
    const manager = SessionManager.inMemory(cwd, { id: scope.sessionId }, checkpoint?.entries);
    if (checkpoint) { if (checkpoint.leafId) manager.branch(checkpoint.leafId); else manager.resetLeaf(); }
    this.session = await createSession(this.selected, {
      sessionManager: manager, sessionStartEvent: { type: "session_start", reason: checkpoint ? "resume" : "startup" },
      researchContext: stored.researchContext, research: { ...options.research, limits: stored.limits },
      researchDependencies: { ...options.researchDependencies, state: this.state, execution: {
        begin: async (toolCallId, toolName, input) => {
          const run = this.requireRun();
          if (this.operations.has(`${run.id}:${toolCallId}`)) throw new SessionError("OPERATION_ALREADY_RECORDED", "本次工具调用已有执行记录，请读取已保存材料并核对结果后继续。");
          const operation: Operation = { id: `${run.id}:${toolCallId}`, runId: run.id, toolCallId, toolName, input: structuredClone(input), status: "started", startedAt: new Date().toISOString() };
          await this.write(() => options.store.operation(scope, this.lease.token, operation));
          this.operations.set(operation.id, operation);
        },
        finish: async (toolCallId, error) => {
          const run = this.currentRun!, operation = this.operations.get(`${run.id}:${toolCallId}`)!;
          operation.status = error === undefined ? "succeeded" : "failed"; operation.endedAt = new Date().toISOString();
          if (error !== undefined) operation.error = String(auditValue(error instanceof Error ? error.message : "工具执行失败", this.secrets));
          const saved = structuredClone(operation);
          await this.write(() => options.store.operation(scope, this.lease.token, saved));
        },
      } },
      network: { ...options.network,
        beforeRequest: async signal => {
          this.lease.signal.throwIfAborted();
          if (this.closed || this.closing) throw new SessionError("SESSION_CLOSED", "研究会话已关闭。");
          // 原生手动压缩是独立操作；请求保护及平台额度仍由统一网络入口执行。
          if (this.manualCompaction) { await options.network?.beforeRequest?.(signal); return; }
          this.requireRun();
          if (options.researchDependencies?.dialogue?.stoppedAtBoundary) throw new SessionError("DISCUSSION_STOPPED", "当前讨论已结束。");
          try {
            await this.control!.modelRequest(AbortSignal.any([signal, this.runAbort!.signal, this.lease.signal]));
            const run = this.requireRun();
            options.researchDependencies?.dialogue?.remainingRequests((run.hardLimits.modelRequests ?? Infinity) - run.used.modelRequests);
          }
          catch (error) {
            if (error instanceof ModelError && error.code === "RUN_BUDGET_EXCEEDED") {
              this.currentRun!.reason = error.message; this.runAbort!.abort(error);
              // 正在发送请求前取消；不能在当前回调中等待整个 Agent 退出。
              void this.session.abort().catch(() => {});
            }
            throw error;
          }
          await options.network?.beforeRequest?.(signal);
        },
        observe: event => {
          const runId = this.manualCompaction ? undefined : this.currentRun?.id;
          this.audit.enqueue("model_request", { ...event, purpose: this.manualCompaction ? "manual_compaction" : "research" }, runId);
          this.emit({ type: "model_request", event });
          if (event.status === 429 && !this.alerted) {
            this.alerted = true;
            this.emit({ type: "alert", code: "MODEL_RATE_LIMITED", connectionId: event.connectionId, runId });
            this.audit.enqueue("alert", { code: "MODEL_RATE_LIMITED", connectionId: event.connectionId }, runId);
          }
          try { options.network?.observe?.(event); } catch { this.notice("observer", "外部请求观测回调发生异常，研究继续执行。"); }
        },
      },
      extensions: {
        authorize: async (request, signal) => {
          try {
            this.requireRun();
            const blocked = options.researchDependencies?.dialogue?.authorize(request);
            if (blocked) return blocked;
            return await this.control!.authorize(request, AbortSignal.any([this.runAbort!.signal, this.lease.signal, ...(signal ? [signal] : [])]));
          } catch (error) {
            if (!signal?.aborted && !this.runAbort?.signal.aborted) this.audit.enqueue("authorization_error", {
              toolCallId: request.toolCallId, toolName: request.toolName,
              name: error instanceof Error ? error.name : typeof error,
              code: error instanceof SessionError ? error.code : undefined,
              message: error instanceof Error ? error.message : "授权处理失败",
            }, this.currentRun?.id);
            throw error;
          }
        },
        context: () => ({ preferences: this.preferences, notices: [...this.notices.values()] }),
        onError: error => { this.audit.enqueue("extension_error", error, this.currentRun?.id); this.notice("extension", "附加扩展发生异常，已保留错误记录。"); },
      },
    });
    this.unsubscribe = this.session.subscribe(event => this.observe(event));
    this.lease.signal.addEventListener("abort", this.onLeaseLost, { once: true });
    if (this.lease.signal.aborted) throw this.lease.signal.reason;
    if (checkpoint) this.checkpointKey = `${checkpoint.entries.length - 1}:${checkpoint.leafId ?? ""}`;
    else await this.checkpoint();
    if (snapshot) this.notice("recovery", `已恢复 ${snapshot.materials.length} 份材料。${this.recoveryBinding ? "部分计算结果未知，继续计算前需要用户确认。" : "已保存的材料与计算记录可以继续使用。"}`);
  }
  private onLeaseLost = () => { void this.abort("执行连接中断").catch(() => {}); };
  private requireRun() {
    this.lease.signal.throwIfAborted();
    if (!this.currentRun || !this.runAbort || this.runAbort.signal.aborted) throw new SessionError("RUN_NOT_ACTIVE", "请通过研究会话服务启动或恢复任务。");
    return this.currentRun;
  }
  private async write(work: () => Promise<void>): Promise<void> {
    this.lease.signal.throwIfAborted();
    return this.writes.add(async () => { this.lease.signal.throwIfAborted(); await work(); }).then(() => {});
  }
  private emit(event: ResearchSessionEvent) {
    for (const listener of this.listeners) {
      try {
        const result = listener(event);
        if (result) void result.catch(() => {});
      } catch { /* 前端或日志订阅者的异常不能中断 Agent。 */ }
    }
  }
  private notice(name: string, message?: string) {
    if (this.notices.get(name) === message) return;
    if (message) this.notices.set(name, message); else this.notices.delete(name);
    this.emit({ type: "notice", name, message });
  }
  subscribe(listener: (event: ResearchSessionEvent) => void | Promise<void>) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  get status() { return { scope: { ...this.scope }, run: structuredClone(this.currentRun ?? this.previousRun), notices: Object.fromEntries(this.notices) }; }
  decideApproval(id: string, approved: boolean, grantedLimit?: number) { return this.approvals.decide(id, approved, grantedLimit); }
  pendingApprovals() { return this.options.store.approvals(this.scope).then(records => records.filter(record => record.status === "pending")); }
  private observe(event: AgentSessionEvent) {
    try {
      if (event.type === "agent_settled" && event.aborted && this.currentRun && !this.options.researchDependencies?.dialogue?.stoppedAtBoundary) {
        this.currentRun.reason ??= "运行已取消";
        this.runAbort?.abort(new SessionError("RUN_CANCELLED", this.currentRun.reason));
      }
      if (event.type === "compaction_start" && event.reason === "manual") { this.manualCompaction = true; this.alerted = false; }
      if (event.type === "compaction_end" && event.reason === "manual") this.manualCompaction = false;
      this.emit({ type: "pi", event });
      if (event.type === "message_update") return;
      if (event.type === "tool_execution_update") {
        const now = Date.now(), last = this.lastProgress.get(event.toolCallId) ?? 0;
        if (now - last < 250) return;
        this.lastProgress.set(event.toolCallId, now);
      }
      if (event.type === "tool_execution_end") this.lastProgress.delete(event.toolCallId);
      let data: unknown = event;
      if (event.type === "message_end" || event.type === "message_start") data = {
        role: event.message.role, ...(event.message.role === "assistant" ? {
          stopReason: event.message.stopReason, error: event.message.errorMessage,
          usage: { ...event.message.usage, cost: this.selected.connection.profile.pricing ? event.message.usage.cost : undefined },
          costKnown: Boolean(this.selected.connection.profile.pricing),
        } : {}),
      };
      else if (event.type === "turn_end") data = { type: event.type };
      else if (event.type === "agent_end") data = { willRetry: event.willRetry, messageCount: event.messages.length };
      else if (event.type === "compaction_end") data = { reason: event.reason, aborted: event.aborted, willRetry: event.willRetry, error: event.errorMessage };
      else if (event.type === "tool_execution_end") {
        data = { ...event, result: event.isError ? event.result : {
          contentTypes: event.result.content?.map((item: { type: string }) => item.type), details: event.result.details,
        } };
      }
      this.audit.enqueue(event.type, data, this.currentRun?.id);
      if (event.type === "turn_end" || event.type === "agent_settled" || (event.type === "compaction_end" && event.result)) {
        // Pi 在 turn_end 的订阅回调之后追加待处理的自定义消息；随后再取得完整条目。
        queueMicrotask(() => { if (!this.closed) void this.checkpoint().catch(() => {}); });
      }
    } catch { this.notice("observer", "运行观测发生异常，研究继续执行。"); }
  }
  private async checkpoint(): Promise<void> {
    const header = this.session.sessionManager.getHeader();
    if (!header) throw new SessionError("CHECKPOINT_INVALID", "Pi 会话缺少标识。");
    const manager = this.session.sessionManager, leafId = manager.getLeafId();
    const key = `${manager.getEntryCount()}:${leafId ?? ""}`;
    if (key === this.checkpointKey) return this.checkpoints.onIdle();
    this.checkpointKey = key;
    // Pi 条目追加后保持原值；仅复制数组，不再复制全部历史正文与材料。
    const checkpoint: Checkpoint = {
      version: 1, entries: [header, ...manager.getEntries()], leafId,
      savedAt: new Date().toISOString(), runId: this.currentRun?.id,
    };
    await this.checkpoints.add(async () => {
      await new Promise<void>(resolve => setImmediate(resolve));
      // 尚未开始写入的旧检查点，由较新的完整状态替代。
      if (key !== this.checkpointKey) return;
      try {
        this.lease.signal.throwIfAborted();
        await this.options.store.checkpoint(this.scope, this.lease.token, checkpoint);
        this.notice("checkpoint", undefined);
      } catch (error) {
        if (this.checkpointKey === key) this.checkpointKey = undefined;
        this.notice("checkpoint", "最新检查点暂时无法保存；已保存材料仍可使用。");
        throw error;
      }
    });
  }
  prompt(text: string, options: { limits?: RunLimits; hardLimits?: RunLimits; signal?: AbortSignal } = {}): Promise<RunState> {
    const data = this.options.researchDependencies?.dialogue?.state;
    // 分段讨论共用原研究预算；等待用户的时间不计入研究时限。
    if (data && data.phase !== "complete" && this.previousRun) {
      const restored = { ...this.previousRun, startedAt: new Date(Date.now() - (data.elapsedMs ?? 0)).toISOString() };
      return this.start(text, options, restored);
    }
    return this.start(text, options);
  }
  resume(options: { signal?: AbortSignal } = {}): Promise<RunState> {
    if (!this.previousRun || this.previousRun.status === "completed") return Promise.reject(new SessionError("NO_INTERRUPTED_RUN", "没有需要续接的中断任务，请提交新的研究请求。"));
    const text = `继续上次中断的研究任务。原始请求：\n${this.previousRun.prompt}\n已恢复的材料可以通过 search_materials 查询，计算状态保留在材料记录中。`;
    const data = this.options.researchDependencies?.dialogue?.state;
    return this.start(text, options, data ? { ...this.previousRun, startedAt: new Date(Date.now() - (data.elapsedMs ?? 0)).toISOString() } : this.previousRun);
  }
  private start(text: string, options: { limits?: RunLimits; hardLimits?: RunLimits; signal?: AbortSignal }, restored?: RunState) {
    if (this.closed || this.closing) return Promise.reject(new SessionError("SESSION_CLOSED", "研究会话已关闭。"));
    if (this.active || !this.session.isIdle) return Promise.reject(new SessionError("SESSION_BUSY", "本会话已有运行中的任务。"));
    if (!text.trim()) return Promise.reject(new SessionError("PROMPT_REQUIRED", "请输入研究请求。"));
    const limits = validateLimits(restored?.limits ?? options.limits ?? {}), hardLimits = validateLimits(restored?.hardLimits ?? options.hardLimits ?? {});
    this.runAbort = new AbortController();
    this.currentRun = restored ? { ...structuredClone(restored), status: "running", reason: undefined } : {
      id: randomUUID(), prompt: text, startedAt: new Date().toISOString(), status: "running", used: { toolCalls: 0, modelRequests: 0, calculations: 0 }, limits, hardLimits,
    };
    const run = this.currentRun;
    this.options.researchDependencies?.dialogue?.start(run.startedAt);
    this.control = new RunControl(run, this.approvals, () => {
      const snapshot = structuredClone(run); return this.write(() => this.options.store.run(this.scope, this.lease.token, snapshot));
    }, this.options.policy, this.recoveryBinding, () => { this.recoveryBinding = undefined; this.notice("recovery", "用户已确认继续计算，已保存材料仍可使用。"); });
    this.active = this.execute(text, options.signal).finally(() => { this.active = undefined; this.currentRun = undefined; this.control = undefined; this.runAbort = undefined; });
    return this.active;
  }
  private async execute(text: string, signal?: AbortSignal): Promise<RunState> {
    const run = this.currentRun!, abort = () => { void this.abort("用户取消").catch(() => {}); };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      this.runAbort!.signal.throwIfAborted();
      const duration = Math.min(run.limits.maxDurationMs ?? Infinity, run.hardLimits.maxDurationMs ?? Infinity);
      if (Number.isFinite(duration)) {
        const remaining = duration - (Date.now() - Date.parse(run.startedAt));
        if (remaining <= 0) { await this.abort("运行时限已到"); this.runAbort!.signal.throwIfAborted(); }
        timer = setTimeout(() => { void this.abort("运行时限已到").catch(() => {}); }, remaining);
      }
      try { this.preferences = await this.options.store.getPreferences(this.scope.ownerId); }
      catch { this.notice("preferences", "偏好设置暂时无法刷新，本次沿用已取得的偏好。"); }
      await this.write(() => this.options.store.run(this.scope, this.lease.token, structuredClone(run)));
      this.alerted = false; this.emit({ type: "run", run: structuredClone(run) });
      this.runAbort!.signal.throwIfAborted();
      await this.session.prompt(text, { source: "rpc", expandPromptTemplates: false });
      const last = this.session.messages.findLast(message => message.role === "assistant");
      run.status = this.runAbort!.signal.aborted || last?.stopReason === "aborted" ? "cancelled" : last?.stopReason === "error" ? "failed" : "completed";
      if (last?.role === "assistant" && last.stopReason === "error") run.reason = String(auditValue(last.errorMessage ?? "模型请求失败", this.secrets));
    } catch (error) {
      run.status = this.runAbort!.signal.aborted ? "cancelled" : "failed";
      run.reason ??= error instanceof SessionError ? error.message : "本次运行未能完成，已保留能够保存的材料。";
      this.audit.enqueue("run_error", { code: error instanceof SessionError ? error.code : "RUN_FAILED" }, run.id);
    } finally {
      signal?.removeEventListener("abort", abort); if (timer) clearTimeout(timer);
      const dialogue = this.options.researchDependencies?.dialogue;
      if (dialogue?.state) {
        dialogue.state.elapsedMs = Math.max(0, Date.now() - Date.parse(run.startedAt));
        if (!this.runAbort!.signal.aborted && (dialogue.waiting || dialogue.reportEndsRun)) {
          run.status = "completed"; delete run.reason;
        } else if (!this.runAbort!.signal.aborted && dialogue.missing && (run.status === "completed" || dialogue.stoppedAtBoundary)) {
          run.status = "failed"; run.reason = dialogue.missing;
        }
      }
      this.lastProgress.clear();
      await this.state.workspace(this.scope).persist().catch(() => this.notice("checkpoint", "材料的最新状态尚未确认保存。"));
      await this.checkpoint().catch(() => this.notice("checkpoint", "最新检查点尚未确认保存。"));
      await this.write(() => this.options.store.run(this.scope, this.lease.token, structuredClone(run))).catch(() => this.notice("checkpoint", "运行结束状态尚未确认保存。"));
      this.previousRun = structuredClone(run); this.emit({ type: "run", run: structuredClone(run) });
    }
    return structuredClone(run);
  }
  async abort(reason = "用户取消") {
    if (this.currentRun) this.currentRun.reason = reason;
    this.runAbort?.abort(new SessionError("RUN_CANCELLED", reason));
    await this.session.abort();
  }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = (async () => {
      try {
        if (this.active || !this.session.isIdle) { await this.abort("会话关闭"); await this.active; }
        await this.checkpoint().catch(() => this.notice("checkpoint", "关闭时检查点未能保存。"));
        await this.writes.onIdle(); await this.audit.close();
      } finally {
        this.closed = true; this.lease.signal.removeEventListener("abort", this.onLeaseLost);
        this.unsubscribe?.(); this.session.dispose(); this.listeners.clear(); await this.lease.release(); this.onClosed();
      }
    })();
    return this.closing;
  }
}
