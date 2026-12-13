import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { ApprovalSchema, RunSchema, type CreateSessionInput, type ResearchInput, type ResearchResults, type RunView, type SessionView } from "@consensus/web-contracts";
import type { ModelService } from "../models/service.js";
import type { ResolvedConnection } from "../models/types.js";
import type { FileScope } from "../research/file-store.js";
import { ResearchWorkspace } from "../research/workspace.js";
import type { ResearchSession, ResearchSessionService } from "../sessions/service.js";
import type { RunLimits, StoredSession } from "../sessions/types.js";
import { publicError, WebError } from "./errors.js";
import { historyTools, publicMessage, redactor, RunStream } from "./events.js";
import { WebInputs } from "./inputs.js";
import { researchDocuments } from "./results.js";
import { researchNotebook } from "./notebook.js";
import type { ModelBinding, WebRequest, WebStore } from "./store.js";
import type { StartResearchInput, StartedResearch } from "@consensus/web-contracts";
import { WebTitles } from "./titles.js";

export type WebModels = Pick<ModelService, "listPresets" | "listConnections" | "discoverModels" | "testConnection" | "saveConnection" | "deleteConnection" | "setDefaultConnection" | "getDefaultConnection" | "resolveSelection" | "resolveBoundTrial"> & Partial<Pick<ModelService, "autoStatus" | "setConnectionEnabled">>;
export interface RunOptions { limits?: RunLimits; hardLimits?: RunLimits }
type Command = { kind: "chat"; message: string } | { kind: "resume"; runId: string } | { kind: "compact" };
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
  private readonly creating = new Map<string, { fingerprint: string; task: Promise<StartedResearch> }>();
  private readonly titles: WebTitles;
  private closing = false;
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
        await this.store.bind(handle.scope, binding(selected), { requestId: input.requestId, fingerprint, question: input.question, title: input.title, parentSessionId: input.parentSessionId });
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
    return { sessionId: scope.sessionId, run: status?.run ? RunSchema.parse(status.run) : recoveredRun(stored.run), notices: status?.notices ?? {}, approvals };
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
    const stream = new RunStream(scope.sessionId, request?.requestId ?? null);
    stream.seed(messages(stored), run, view.approvals, tools, view.notices);
    stream.finish(request ? request.status === "active" ? "interrupted" : request.status : run?.status === "running" ? "interrupted" : run?.status ?? "completed", run, request?.error);
    return stream;
  }
  async events(scope: FileScope, requestId?: string): Promise<RunStream> {
    await this.load(scope);
    this.titles.schedule(scope);
    const active = this.active.get(key(scope));
    if (active && (!requestId || active.request.requestId === requestId)) return active.ready;
    const prior = requestId ? await this.store.request(scope, requestId) : undefined;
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
    const ready = deferred<RunStream>();
    const entry: Active = { request: { ...scope, requestId, kind: command.kind, fingerprint, status: "active" },
      ready: ready.promise, task: Promise.resolve(), cancelled: false };
    // 同步登记后再执行异步读取，两个同时到达的 POST 也只能创建一次运行。
    this.active.set(key(scope), entry);
    entry.task = this.execute(entry, command, ready).finally(() => { if (this.active.get(key(scope)) === entry) this.active.delete(key(scope)); });
    return entry.ready;
  }
  private async execute(entry: Active, command: Command, ready: ReturnType<typeof deferred<RunStream>>) {
    const request = entry.request;
    let claimed = false, unsubscribe: (() => void) | undefined;
    let outcome: WebRequest["status"] = "failed";
    try {
      const { bound, stored } = await this.load(request);
      const prior = await this.store.request(request, request.requestId);
      if (prior) {
        if (prior.fingerprint !== request.fingerprint) throw new WebError("REQUEST_CONFLICT", "相同 requestId 不能用于不同内容。", 409);
        ready.resolve(await this.snapshot(request, prior)); return;
      }
      if (command.kind === "resume" && (stored.run?.id !== command.runId || stored.run.status === "completed")) {
        throw new WebError("RUN_CONFLICT", "请求恢复的运行已变更或已完成。", 409);
      }
      const selected = await this.selected(request, bound);
      this.available();
      const accepted = await this.store.claim(request);
      if (!accepted.created) {
        if (accepted.request.fingerprint !== request.fingerprint) throw new WebError("REQUEST_CONFLICT", "相同 requestId 不能用于不同内容。", 409);
        ready.resolve(await this.snapshot(request, accepted.request)); return;
      }
      claimed = true;
      const handle = entry.handle = await this.research.open(selected, request.sessionId);
      const stream = entry.stream = new RunStream(request.sessionId, request.requestId, redactor([selected.apiKey]), Boolean(selected.connection.profile.pricing));
      stream.seed(handle.session.sessionManager.getBranch().flatMap(item => item.type === "message" ? [item.message] : []),
        handle.status.run ?? null, (await handle.pendingApprovals()).map(value => ApprovalSchema.parse(value)), [], handle.status.notices);
      entry.inputs = new WebInputs(request, (await this.store.inputs(request)).map(value => ({ ...value, status: value.status === "queued" ? "interrupted" : value.status })),
        this.store, handle.session, () => handle.status.run?.status === "running" ? handle.status.run.id : undefined,
        () => stream.notice("inputs", "补充消息状态暂时无法保存，请检查消息记录。"));
      unsubscribe = handle.subscribe(event => { stream.observe(event); if (event.type === "pi") entry.inputs?.observe(event.event); });
      const options = command.kind === "chat" ? await this.runOptions(request.ownerId) : {};
      this.available();
      if (entry.cancelled) throw new WebError("RUN_CANCELLED", "请求已取消。", 409);
      const execution = command.kind === "chat" ? handle.prompt(command.message, options)
        : command.kind === "resume" ? handle.resume() : handle.session.compact().then(() => undefined);
      // 先给 Promise 注册处理，随后保存 runId；数据库变慢也不会产生未处理的拒绝。
      const settled = execution.then(run => ({ run }), error => ({ error }));
      request.run = handle.status.run;
      await this.store.update(request).catch(() => stream.notice("web_request", "请求状态暂时无法保存；研究仍在执行。"));
      ready.resolve(stream);
      const result = await settled;
      if ("error" in result) throw result.error;
      if (result.run) request.run = RunSchema.parse(result.run);
      outcome = command.kind === "compact" ? entry.cancelled ? "cancelled" : "completed"
        : request.run?.status === "running" ? "interrupted" : request.run?.status ?? "failed";
      if (outcome === "failed") request.error = { code: "RUN_FAILED", message: redactor([selected.apiKey])(request.run?.reason ?? "研究执行失败。"), requestId: request.requestId };
    } catch (error) {
      if (entry.cancelled) outcome = "cancelled";
      else request.error = publicError(error, request.requestId).body;
      if (!entry.stream) ready.reject(error);
      else ready.resolve(entry.stream);
    } finally {
      await entry.inputs?.close().catch(() => entry.stream?.notice("inputs", "部分补充消息的保存状态未确认，请重新连接查看。"));
      // close 会等待原有检查点及审计处理完成，再释放执行租约。
      try { await entry.handle?.close(); } catch { entry.stream?.notice("checkpoint", "关闭时未能确认全部状态已保存。" ); }
      unsubscribe?.();
      if (claimed) {
        request.status = outcome;
        await this.store.update(request).catch(() => entry.stream?.notice("web_request", "请求结束状态尚未确认保存；重新连接时请检查会话状态。"));
        entry.stream?.finish(request.status, request.run ?? null, request.error);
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
    if (active.request.requestId !== requestId || (runId && active.handle?.status.run?.id !== runId)) throw new WebError("RUN_CONFLICT", "当前运行与取消请求不一致。", 409);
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
    const active = [...this.active.values()];
    for (const entry of active) entry.cancelled = true;
    await Promise.allSettled(active.map(async entry => { await entry.handle?.abort("服务关闭"); await entry.task; }));
  }
}
