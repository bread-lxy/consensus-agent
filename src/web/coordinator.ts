import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { ApprovalSchema, RunSchema, type DiscussionReply, type DiscussionState, type CreateSessionInput, type QueuedInput, type ResearchInput, type ResearchResults, type RunView, type SessionView } from "@consensus/web-contracts";
import type { ModelService } from "../models/service.js";
import type { ResolvedConnection } from "../models/types.js";
import type { FileScope } from "../research/file-store.js";
import { ResearchWorkspace } from "../research/workspace.js";
import type { ResearchSession, ResearchSessionService } from "../sessions/service.js";
import type { RunLimits, StoredSession } from "../sessions/types.js";
import { publicError, WebError } from "./errors.js";
import { historyTools, publicMessage, redactor, RunStream } from "./events.js";
import { ResearchDialogue } from "../sessions/dialogue.js";
import { prepareDiscussion, settleDiscussion } from "./discussion.js";
import { WebInputs } from "./inputs.js";
import { researchDocuments } from "./results.js";
import { researchNotebook } from "./notebook.js";
import type { ModelBinding, WebRequest, WebStore } from "./store.js";
import type { StartResearchInput, StartedResearch } from "@consensus/web-contracts";
import { WebTitles } from "./titles.js";

export type WebModels = Pick<ModelService, "listPresets" | "listConnections" | "discoverModels" | "testConnection" | "saveConnection" | "deleteConnection" | "setDefaultConnection" | "getDefaultConnection" | "resolveSelection" | "resolveBoundTrial"> & Partial<Pick<ModelService, "autoStatus" | "setConnectionEnabled">>;
export interface RunOptions { limits?: RunLimits; hardLimits?: RunLimits }
type Command = { kind: "chat"; message: string; discussion?: DiscussionReply } | { kind: "resume"; runId: string } | { kind: "compact" };
interface Handoff { ids: string[]; firstId: string; parent: Active }
interface Active {
  request: WebRequest; ready: Promise<RunStream>; task: Promise<void>; handle?: ResearchSession;
  stream?: RunStream; inputs?: WebInputs; cancelled: boolean;
}
const cwd = fileURLToPath(new URL("../../", import.meta.url));
const key = (scope: FileScope) => JSON.stringify([scope.ownerId, scope.sessionId]);
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function binding(selected: ResolvedConnection): ModelBinding {
  const c = selected.connection;
  return { source: selected.source, connectionId: c.id, providerId: c.providerId, modelId: c.modelId,
    identity: hash([selected.source, c.providerId, c.modelId, c.api, c.baseUrl, c.fullUrl]) };
}
function messages(stored: StoredSession) {
  const checkpoint = stored.checkpoint;
  if (!checkpoint) return [];
  const manager = SessionManager.inMemory(cwd, { id: stored.scope.sessionId }, checkpoint.entries);
  if (checkpoint.leafId) manager.branch(checkpoint.leafId); else manager.resetLeaf();
  return manager.getBranch().flatMap(entry => entry.type === "message" ? [entry.message] : []);
}
function recoveredRun(run?: RunView): RunView | null {
  return run ? RunSchema.parse(run.status === "running" ? { ...run, status: "interrupted", reason: "服务进程中断，请确认后恢复研究。" } : run) : null;
}

/** HTTP 连接只订阅显示；此对象持有整个运行，负责等待现有服务完成保存。 */
export class WebCoordinator {
  private readonly active = new Map<string, Active>();
  private readonly pendingFinals = new Map<string, WebRequest>();
  private readonly creating = new Map<string, { fingerprint: string; task: Promise<StartedResearch> }>();
  private readonly titles: WebTitles;
  private closing = false;
  get busy() { return this.closing || this.active.size > 0 || this.creating.size > 0 || this.pendingFinals.size > 0; }
  constructor(readonly models: WebModels, readonly research: ResearchSessionService, readonly store: WebStore,
    private readonly runOptions: (ownerId: string) => RunOptions | Promise<RunOptions> = () => ({})) {
    this.titles = new WebTitles(store, async scope => this.selected(scope, (await this.load(scope)).bound), research.options.network);
  }
  private async selected(scope: FileScope, bound: ModelBinding) {
    const selected = bound.source === "trial" ? await this.models.resolveBoundTrial(scope.ownerId, bound.modelId)
      : await this.models.resolveSelection(scope.ownerId, { mode: "explicit", connectionId: bound.connectionId });
    if (binding(selected).identity !== bound.identity) throw new WebError("MODEL_BINDING_CHANGED", "原会话的模型或服务地址已变更，请创建新的会话。", 409);
    return selected;
  }
  startTitles() { this.titles.start(); }
  async retryTitle(scope: FileScope) { this.available(); await this.load(scope); return this.titles.retry(scope); }
  private available() {
    if (this.closing || this.store.signal?.aborted) throw new WebError("WEB_UNAVAILABLE", "服务正在关闭，请稍后重新连接。", 503);
  }
  async load(scope: FileScope) {
    const [bound, stored] = await Promise.all([this.store.binding(scope), this.research.options.store.load(scope)]);
    if (!bound || !stored) throw new WebError("SESSION_NOT_FOUND", "研究会话不存在或不属于当前用户。", 404);
    return { bound, stored };
  }
  async create(ownerId: string, input: CreateSessionInput): Promise<SessionView> {
    this.available();
    const selected = await this.models.resolveSelection(ownerId, input.selection);
    this.available();
    const handle = await this.research.create(selected, input.context);
    try {
      await this.store.bind(handle.scope, binding(selected));
      return { sessionId: handle.scope.sessionId, run: null, notices: {}, approvals: [] };
    } finally { await handle.close(); }
  }
  startResearch(ownerId: string, input: StartResearchInput): Promise<StartedResearch> {
    this.available();
    const id = JSON.stringify([ownerId, input.requestId]), fingerprint = hash(input), previous = this.creating.get(id);
    if (previous) {
      if (previous.fingerprint !== fingerprint) return Promise.reject(new WebError("REQUEST_CONFLICT", "相同 requestId 不能用于不同内容。", 409));
      return previous.task;
    }
    const task = this.createAndStart(ownerId, input, fingerprint).finally(() => { this.creating.delete(id); });
    this.creating.set(id, { fingerprint, task }); return task;
  }
  private async createAndStart(ownerId: string, input: StartResearchInput, fingerprint: string): Promise<StartedResearch> {
    if (input.parentSessionId) await this.load({ ownerId, sessionId: input.parentSessionId });
    let saved = await this.store.createdResearch(ownerId, input.requestId);
    if (saved && saved.fingerprint !== fingerprint) throw new WebError("REQUEST_CONFLICT", "相同 requestId 不能用于不同内容。", 409);
    if (!saved) {
      const selected = await this.models.resolveSelection(ownerId, input.selection);
      this.available();
      const handle = await this.research.create(selected, input.context);
      try {
        await this.store.bind(handle.scope, binding(selected), { requestId: input.requestId, fingerprint, question: input.question, title: input.title, parentSessionId: input.parentSessionId,
          discussion: input.mode === "interactive" ? { phase: "survey", version: 0, searchLimit: input.searchLimit } : undefined });
        saved = { sessionId: handle.scope.sessionId, fingerprint };
      } finally { await handle.close(); }
    }
    const scope = { ownerId, sessionId: saved.sessionId };
    // 创建记录先保存，再提交原有 chat 运行；丢失响应后的重试仍使用同一个会话和请求。
    await this.start(scope, input.requestId, { kind: "chat", message: input.question });
    this.titles.schedule(scope);
    return { sessionId: saved.sessionId, requestId: input.requestId };
  }
  async view(scope: FileScope): Promise<SessionView> {
    const { stored } = await this.load(scope), active = this.active.get(key(scope));
    const status = active?.handle?.status;
    const approvals = (await this.research.options.store.approvals(scope)).map(value => ApprovalSchema.parse(value));
    // 只读访问不获取执行租约；进程中断后，旧审批不能在新进程里直接授权。
    if (!active) for (const approval of approvals) if (approval.status === "pending") approval.status = "cancelled";
    return { sessionId: scope.sessionId, run: status?.run ? RunSchema.parse(status.run) : recoveredRun(stored.run), notices: status?.notices ?? {}, approvals,
      discussion: active?.stream?.discussion ?? await this.store.discussion(scope) };
  }
  async history(scope: FileScope) {
    const { stored } = await this.load(scope);
    return messages(stored).flatMap((value, index) => { const result = publicMessage(value, `m${index}`); return result ? [result] : []; });
  }
  async results(scope: FileScope): Promise<ResearchResults> {
    const { stored, bound } = await this.load(scope), workspace = await this.workspace(scope);
    const history = messages(stored).flatMap((value, index) => { const result = publicMessage(value, `m${index}`); return result ? [result] : []; });
    return { sessionId: scope.sessionId, context: stored.researchContext,
      model: { source: bound.source, modelId: bound.modelId, providerId: bound.providerId }, parentSessionId: await this.store.parent(scope),
      messages: history, ...researchDocuments(history, workspace), tools: historyTools(messages(stored), await this.research.options.store.operations(scope)),
      run: (await this.view(scope)).run, materials: workspace.exportRecoveryState().materials.map(item => workspace.describe(workspace.get(item.id))) };
  }
  async notebook(scope: FileScope) {
    const { stored } = await this.load(scope);
    return researchNotebook(scope.sessionId, await this.workspace(scope), messages(stored), (await this.view(scope)).run);
  }
  async inputs(scope: FileScope) {
    await this.load(scope);
    const active = this.active.get(key(scope));
    return active?.inputs ? structuredClone(active.inputs.values) : (await this.store.inputs(scope)).map(value => ({ ...value, status: value.status === "queued" ? "interrupted" as const : value.status }));
  }
  async submitInput(scope: FileScope, input: ResearchInput) {
    this.available(); await this.load(scope);
    const active = this.active.get(key(scope));
    if (active) await active.ready;
    if (active?.inputs && !active.cancelled) return active.inputs.add(input);
    const previous = (await this.store.inputs(scope)).find(value => value.requestId === input.requestId);
    if (previous && previous.message === input.message && (previous.originalPriority ?? previous.priority) === input.priority) return { ...previous, status: previous.status === "queued" ? "interrupted" as const : previous.status };
    throw new WebError("RUN_NOT_ACTIVE", "当前处理已结束，请重新发送消息。", 409);
  }
  async changeInput(scope: FileScope, inputId: string, action: "cancel" | "promote") {
    this.available(); await this.load(scope);
    const active = this.active.get(key(scope));
    if (!active?.inputs || active.cancelled) throw new WebError("RUN_NOT_ACTIVE", "当前处理已结束，未投递的文本仍保留在消息记录中。", 409);
    return active.inputs.change(inputId, action);
  }
  private async snapshot(scope: FileScope, request?: WebRequest) {
    const { stored } = await this.load(scope);
    const view = await this.view(scope);
    const run = recoveredRun(request?.run ?? stored.run);
    const operations = await this.research.options.store.operations(scope);
    const tools = historyTools(messages(stored), operations);
    const stream = new RunStream(scope.sessionId, request?.requestId ?? null, undefined, false, request?.kind);
    stream.seed(messages(stored), run, view.approvals, tools, { ...request?.notices, ...view.notices,
      ...(request && this.pendingFinals.get(key(scope))?.requestId === request.requestId ? { web_request: "请求结束状态尚未确认保存，后续研究将先恢复保存。" } : {}) });
    // 工具提交后、请求终态写入前如果重启，等待中的提案已经单独保存到会话。
    const saved = view.discussion;
    stream.discussion = saved?.pending && saved.version === request?.discussion?.version ? saved : request?.discussion ?? saved;
    stream.finish(request ? request.status === "active" ? "interrupted" : request.status : run?.status === "running" ? "interrupted" : run?.status ?? "completed", run, request?.error, request?.nextRequestId);
    return stream;
  }
  async events(scope: FileScope, requestId?: string): Promise<RunStream> {
    await this.load(scope);
    this.titles.schedule(scope);
    const active = this.active.get(key(scope));
    if (active && (!requestId || active.request.requestId === requestId)) return active.ready;
    const pending = this.pendingFinals.get(key(scope));
    const prior = pending && (!requestId || pending.requestId === requestId) ? pending
      : requestId ? await this.store.request(scope, requestId) : await this.store.latestRequest(scope);
    // 数据库读取期间可能开始新操作，优先订阅该操作，避免恢复旧快照。
    const current = this.active.get(key(scope));
    if (current && (!requestId || current.request.requestId === requestId)) return current.ready;
    if (requestId && !prior) throw new WebError("REQUEST_NOT_FOUND", "该请求尚未提交或不存在。", 404);
    return this.snapshot(scope, prior);
  }
  start(scope: FileScope, requestId: string, command: Command): Promise<RunStream> {
    this.available();
    const fingerprint = hash(command), prior = this.active.get(key(scope));
    if (prior) {
      if (prior.request.requestId !== requestId) return Promise.reject(new WebError("SESSION_BUSY", "本会话已有运行中的请求。", 409));
      if (prior.request.fingerprint !== fingerprint) return Promise.reject(new WebError("REQUEST_CONFLICT", "相同 requestId 不能用于不同内容。", 409));
      return prior.ready;
    }
    return this.launch({ ...scope, requestId, kind: command.kind, fingerprint, status: "active" }, command).ready;
  }
  private launch(request: WebRequest, command: Command, handoff?: Handoff): Active {
    const ready = deferred<RunStream>();
    const entry: Active = { request, ready: ready.promise, task: Promise.resolve(), cancelled: handoff?.parent.cancelled ?? false };
    // 同步登记后才进入异步读取；压缩与新研究交接也使用同一个会话入口。
    this.active.set(key(request), entry);
    entry.task = this.execute(entry, command, ready, handoff).finally(() => { if (this.active.get(key(request)) === entry) this.active.delete(key(request)); });
    return entry;
  }
  private async retryWrite(write: () => Promise<void>) {
    for (let attempt = 0; ; attempt++) {
      try { await write(); return; }
      catch (error) {
        const code = (error as { code?: string })?.code;
        if (attempt >= 2 || this.store.signal?.aborted || code === "WEB_LEASE_LOST" || code === "REQUEST_CONFLICT" || code === "DISCUSSION_CONFLICT" || code === "57014" ||
            (error instanceof Error && /timeout|timed out|connection.*(?:closed|terminated)/i.test(error.message))) throw error;
        await delay(attempt === 0 ? 200 : 800, undefined, { signal: this.store.signal });
      }
    }
  }
  private async saveFinal(request: WebRequest) {
    const final = structuredClone(request); this.pendingFinals.set(key(request), final);
    try {
      await this.retryWrite(() => this.store.update(final));
      if (this.pendingFinals.get(key(request)) === final) this.pendingFinals.delete(key(request));
      return true;
    } catch { return false; }
  }
  private async restoreFinal(scope: FileScope) {
    const pending = this.pendingFinals.get(key(scope));
    if (!pending) return;
    if (!await this.saveFinal(pending)) throw new WebError("REQUEST_SAVE_PENDING", "上次请求的结束状态尚未保存，请稍后重新发送。", 503);
  }
  private async execute(entry: Active, command: Command, ready: ReturnType<typeof deferred<RunStream>>, handoff?: Handoff) {
    const request = entry.request;
    let claimed = Boolean(handoff), unsubscribe: (() => void) | undefined;
    let outcome: WebRequest["status"] = "failed", restoredMessages: unknown[] = [];
    let replyText: string | undefined, restore: DiscussionState["pending"], dialogue: ResearchDialogue | undefined;
    try {
      const { bound, stored } = await this.load(request);
      if (handoff) restoredMessages = messages(stored);
      if (!handoff) {
        const pending = this.pendingFinals.get(key(request));
        if (pending?.requestId === request.requestId) {
          if (pending.fingerprint !== request.fingerprint) throw new WebError("REQUEST_CONFLICT", "相同 requestId 不能用于不同内容。", 409);
          ready.resolve(await this.snapshot(request, pending)); return;
        }
        await this.restoreFinal(request);
        // 此入口已占据 active，且尚未 claim/open；有效实例锁保证没有另一执行进程。
        await this.store.interruptOrphans(request);
        const prior = await this.store.request(request, request.requestId);
        if (prior) {
          if (prior.fingerprint !== request.fingerprint) throw new WebError("REQUEST_CONFLICT", "相同 requestId 不能用于不同内容。", 409);
          ready.resolve(await this.snapshot(request, prior)); return;
        }
      }
      if (command.kind === "resume" && (stored.run?.id !== command.runId || stored.run.status === "completed")) {
        throw new WebError("RUN_CONFLICT", "请求恢复的运行已变更或已完成。", 409);
      }
      if (entry.cancelled || handoff?.parent.cancelled) throw new WebError("RUN_CANCELLED", "请求已取消。", 409);
      if (!handoff) {
        const current = await this.store.discussion(request);
        const reply = command.kind === "chat" ? command.discussion : undefined;
        replyText = prepareDiscussion(request, current, reply);
        if (reply?.action === "revise") restore = current?.pending;
      }
      const selected = await this.selected(request, bound);
      this.available();
      if (!handoff) {
        const accepted = await this.store.claim(request);
        if (!accepted.created) {
          if (accepted.request.fingerprint !== request.fingerprint) throw new WebError("REQUEST_CONFLICT", "相同 requestId 不能用于不同内容。", 409);
          ready.resolve(await this.snapshot(request, accepted.request)); return;
        }
        claimed = true;
      }
      dialogue = new ResearchDialogue(structuredClone(request.discussion), redactor([selected.apiKey]),
        state => this.retryWrite(() => this.store.checkpointDiscussion(request, state)));
      const handle = entry.handle = await this.research.open(selected, request.sessionId, dialogue);
      const stream = entry.stream = new RunStream(request.sessionId, request.requestId, redactor([selected.apiKey]), Boolean(selected.connection.profile.pricing), command.kind);
      stream.discussion = request.discussion;
      stream.seed(handle.session.sessionManager.getBranch().flatMap(item => item.type === "message" ? [item.message] : []),
        handle.status.run ?? null, (await handle.pendingApprovals()).map(value => ApprovalSchema.parse(value)), [], handle.status.notices);
      entry.inputs = new WebInputs(request, (await this.store.inputs(request)).map(value => ({ ...value, status: value.status === "queued" && !handoff?.ids.includes(value.requestId) ? "interrupted" : value.status })),
        this.store, handle.session, () => handle.status.run?.status === "running" ? handle.status.run.id : undefined,
        () => stream.notice("inputs", "补充消息状态暂时无法保存，请检查消息记录。"),
        { requestId: request.requestId, kind: command.kind, active: () => !entry.cancelled && this.active.get(key(request)) === entry });
      unsubscribe = handle.subscribe(event => { stream.observe(event); if (event.type === "pi") entry.inputs?.observe(event.event); });
      const options = command.kind === "chat" ? await this.runOptions(request.ownerId) : {};
      this.available();
      if (entry.cancelled || handoff?.parent.cancelled) throw new WebError("RUN_CANCELLED", "请求已取消。", 409);
      if (handoff) await entry.inputs.prepareHandoff(handoff.ids, handoff.firstId);
      if (entry.cancelled || handoff?.parent.cancelled) throw new WebError("RUN_CANCELLED", "请求已取消。", 409);
      const execution = command.kind === "chat" ? handle.prompt(replyText ?? command.message, options)
        : command.kind === "resume" ? handle.resume() : handle.session.compact().then(() => undefined);
      // 先给 Promise 注册处理，随后保存 runId；数据库变慢也不会产生未处理的拒绝。
      const settled = execution.then(run => ({ run }), error => ({ error }));
      request.run = handle.status.run;
      if (handoff && request.run) await entry.inputs.bindRun(handoff.ids, request.run.id).catch(() => stream.notice("inputs", "消息运行编号暂时无法保存，请检查消息记录。"));
      // 请求已经登记，订阅者可以立刻读取正文和工具，不需要再等待运行编号写入。
      ready.resolve(stream);
      await this.store.update(request).catch(() => stream.notice("web_request", "请求状态暂时无法保存；研究仍在执行。"));
      const result = await settled;
      if ("error" in result) {
        if (command.kind === "compact") throw new WebError("COMPACTION_FAILED",
          redactor([selected.apiKey])("上下文压缩未完成：" + (result.error instanceof Error ? result.error.message : "请稍后重新尝试。")), 503);
        throw result.error;
      }
      if (result.run) request.run = RunSchema.parse(result.run);
      outcome = command.kind === "compact" ? entry.cancelled ? "cancelled" : "completed"
        : request.run?.status === "running" ? "interrupted" : request.run?.status ?? "failed";
      if (outcome === "failed") request.error = { code: "RUN_FAILED", message: redactor([selected.apiKey])(request.run?.reason ?? "研究执行失败。"), requestId: request.requestId };
    } catch (error) {
      if (entry.cancelled || handoff?.parent.cancelled) outcome = "cancelled";
      else request.error = publicError(error, request.requestId).body;
      if (!entry.stream && handoff) {
        // 后继已登记，取消或打开失败也必须提供事件流；避免交接 GET 读到临时 409。
        entry.stream = new RunStream(request.sessionId, request.requestId, undefined, false, command.kind);
        entry.stream.seed(restoredMessages, request.run ?? null);
      }
      if (!entry.stream) ready.reject(error);
      else ready.resolve(entry.stream);
    } finally {
      let queued: QueuedInput[] = [], saved = true;
      try { queued = await entry.inputs?.close(command.kind === "compact" && outcome === "completed" && !entry.cancelled) ?? []; }
      catch { saved = false; entry.stream?.notice("inputs", "部分补充消息的保存状态未确认，请重新连接查看。"); }
      // 必须先保存 Pi 压缩结果，再登记下一条研究，不能让交接绕过持久会话服务。
      try { await entry.handle?.close(); } catch { saved = false; entry.stream?.notice("checkpoint", "关闭时未能确认全部状态已保存。"); }
      if (entry.handle?.status.notices.checkpoint) saved = false;
      unsubscribe?.();
      if (handoff && !entry.inputs) {
        const values = await this.store.inputs(request).catch(() => undefined);
        if (values) {
          for (const value of values) if (handoff.ids.includes(value.requestId) && value.status === "queued") value.status = "interrupted";
          await this.store.saveInputs(request, values).catch(() => {});
        }
      }
      if (claimed) {
        request.status = entry.cancelled ? "cancelled" : outcome;
        if (request.discussion) {
          settleDiscussion(request, dialogue?.state ?? request.discussion, restore);
          if (entry.stream) entry.stream.discussion = request.discussion;
        }
        request.notices = Object.fromEntries(Object.entries(entry.stream?.state.notices ?? {}).filter(([name]) => name.startsWith("compaction_error:")));
        let successor: Active | undefined;
        if (queued.length && saved && !entry.cancelled && !this.closing) {
          const first = queued.find(value => value.priority === "steer") ?? queued[0]!;
          const nextCommand: Command = { kind: "chat", message: first.message };
          const next: WebRequest = { ownerId: request.ownerId, sessionId: request.sessionId, requestId: first.requestId,
            kind: "chat", fingerprint: hash(nextCommand), status: "active" };
          try {
            prepareDiscussion(next, await this.store.discussion(request));
            await this.retryWrite(() => this.store.handoff(request, next));
            request.nextRequestId = next.requestId;
            successor = this.launch(next, nextCommand, { ids: queued.map(value => value.requestId), firstId: first.requestId, parent: entry });
            // ready 失败仍有已经登记的请求；GET 会读到它的失败终态，不重放消息。
            await successor.ready.catch(() => {});
          } catch { entry.stream?.notice("inputs", "压缩后的消息交接尚未确认，已保留待发消息，请检查后继续。"); }
        }
        if (!successor) {
          if (queued.length) await entry.inputs?.interrupt(queued.map(value => value.requestId)).catch(() => {});
          if (!await this.saveFinal(request)) entry.stream?.notice("web_request", "请求结束状态尚未确认保存；后续研究将先恢复保存。");
        }
        entry.stream?.finish(request.status, request.run ?? null, request.error, request.nextRequestId);
      }
    }
  }
  async cancel(scope: FileScope, requestId: string, runId?: string) {
    await this.load(scope);
    const active = this.active.get(key(scope));
    if (!active) {
      if (!await this.store.request(scope, requestId)) throw new WebError("REQUEST_NOT_FOUND", "该请求不存在。", 404);
      return this.view(scope);
    }
    let inherited = false;
    if (active.request.requestId !== requestId) {
      const previous = await this.store.request(scope, requestId);
      inherited = previous?.kind === "compact" && previous.nextRequestId === active.request.requestId;
    }
    if ((!inherited && active.request.requestId !== requestId) || (!inherited && runId && active.handle?.status.run?.id !== runId)) {
      throw new WebError("RUN_CONFLICT", "当前运行与取消请求不一致。", 409);
    }
    active.cancelled = true;
    await active.handle?.abort(); await active.task;
    return this.view(scope);
  }
  async decide(scope: FileScope, approvalId: string, approved: boolean, grantedLimit?: number) {
    await this.load(scope);
    const handle = this.active.get(key(scope))?.handle;
    if (!handle) throw new WebError("APPROVAL_NOT_PENDING", "该会话当前没有等待中的运行审批。", 409);
    return ApprovalSchema.parse(await handle.decideApproval(approvalId, approved, grantedLimit));
  }
  async workspace(scope: FileScope): Promise<ResearchWorkspace> {
    const { stored } = await this.load(scope), handle = this.active.get(key(scope))?.handle;
    const saved = handle?.state.workspace(scope).exportRecoveryState() ?? stored.workspace ?? stored.checkpoint?.workspace;
    const view = new ResearchWorkspace(scope, this.research.options.files, stored.limits);
    if (!saved) return view;
    // 计算正文只向网页提供计算代码、日志及结果，排除沙盒服务地址等服务端字段。
    const snapshot = { ...saved, materials: saved.materials.map(material => {
      if (!material.calculation) return material;
      const { sandboxId: _id, sandboxService: _service, sandboxExpiresAt: _expires, ...calculation } = material.calculation;
      const text = JSON.stringify(calculation, null, 2);
      return { ...material, calculation, text, sha256: createHash("sha256").update(text).digest("hex") };
    }) };
    view.restoreState(snapshot); return view;
  }
  async close() {
    this.closing = true;
    await Promise.allSettled([...this.creating.values()].map(entry => entry.task));
    await this.titles.close();
    while (this.active.size) {
      const active = [...this.active.values()];
      for (const entry of active) entry.cancelled = true;
      await Promise.allSettled(active.map(async entry => { await entry.handle?.abort("服务关闭"); await entry.task; }));
    }
  }
}
