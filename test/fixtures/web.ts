import { isDeepStrictEqual } from "node:util";
import { createWebApp, type WebAppOptions } from "../../src/web/app.js";
import { provisionalTitle, validateDiscussionWrite, validateDiscussionCheckpoint, type ModelBinding, type WebRequest, type WebStore, type ResearchCreation } from "../../src/web/store.js";
import { WebError } from "../../src/web/errors.js";
import type { FileScope } from "../../src/research/file-store.js";
import { MemoryFileStore } from "../../src/research/file-store.js";
import { ResearchSessionService, type ResearchSessionOptions } from "../../src/sessions/service.js";
import { MemorySessionStore } from "./session-store.js";
import { modelServer, selection, ownerA, ownerB } from "./model-server.js";
import { ConsensusClient } from "@consensus/web-client";
import type { WebModels } from "../../src/web/coordinator.js";
import type { PublicConnection } from "../../src/models/types.js";
import { DiscussionStateSchema, type DiscussionState, type QueuedInput } from "@consensus/web-contracts";
import { listPresets } from "../../src/models/catalog.js";

function terminalDataEqual(first: WebRequest, second: WebRequest) {
  const data = (value: WebRequest) => JSON.parse(JSON.stringify({ run: value.run ?? null, error: value.error ?? null, notices: value.notices ?? {}, discussion: value.discussion ?? null, expectedVersion: value.expectedVersion ?? null }));
  return isDeepStrictEqual(data(first), data(second));
}
export class MemoryWebStore implements WebStore {
  readonly bindings = new Map<string, ModelBinding>(); readonly requests = new Map<string, WebRequest>();
  readonly discussions = new Map<string, DiscussionState>();
  readonly creations = new Map<string, { sessionId: string; fingerprint: string }>();
  readonly titles = new Map<string, { question?: string; title: string; status: string; manual: boolean }>();
  readonly titleJobs = new Map<string, { attempts: number; next: number }>();
  readonly queued = new Map<string, QueuedInput[]>(); readonly parents = new Map<string, string>();
  key(scope: FileScope) { return JSON.stringify([scope.ownerId, scope.sessionId]); }
  async start() { for (const request of this.requests.values()) if (request.status === "active") request.status = "interrupted"; }
  async bind(scope: FileScope, binding: ModelBinding, creation?: ResearchCreation) {
    const discussion = creation?.discussion && DiscussionStateSchema.parse(creation.discussion);
    if (discussion && discussion.version !== 0) throw new WebError("DISCUSSION_CONFLICT", "讨论版本无效", 409);
    if (discussion) this.discussions.set(this.key(scope), structuredClone(discussion));
    this.bindings.set(this.key(scope), structuredClone(binding));
    if (creation?.parentSessionId) this.parents.set(this.key(scope), creation.parentSessionId);
    if (creation) this.creations.set(scope.ownerId + creation.requestId, { sessionId: scope.sessionId, fingerprint: creation.fingerprint });
    this.titles.set(this.key(scope), { question: creation?.question, title: creation?.title ?? (creation ? provisionalTitle(creation.question) : "新研究"),
      status: creation && !creation.title ? "pending" : "ready", manual: !creation || Boolean(creation.title) });
  }
  async createdResearch(ownerId: string, requestId: string) { return this.creations.get(ownerId + requestId); }
  async pendingTitle(scope: FileScope) { const title = this.titles.get(this.key(scope)); return title?.status === "pending" && !title.manual ? title.question : undefined; }
  async pendingTitles(limit: number) {
    return [...this.titles].flatMap(([key, title]) => {
      const job = this.titleJobs.get(key);
      if (title.manual || title.status !== "pending" || (job?.next ?? 0) > Date.now()) return [];
      if ((job?.attempts ?? 0) >= 3) { title.status = "failed"; return []; }
      const [ownerId, sessionId] = JSON.parse(key); return [{ ownerId, sessionId }];
    }).slice(0, limit);
  }
  async claimTitle(scope: FileScope) {
    const key = this.key(scope), title = this.titles.get(key), job = this.titleJobs.get(key) ?? { attempts: 0, next: 0 };
    if (!title?.question || title.manual || title.status !== "pending" || job.attempts >= 3 || job.next > Date.now()) return undefined;
    this.titleJobs.set(key, { attempts: job.attempts + 1, next: Date.now() + 90_000 });
    return { question: title.question, attempt: job.attempts + 1 };
  }
  async failTitle(scope: FileScope, question: string, delayMs: number) {
    const key = this.key(scope), title = this.titles.get(key), job = this.titleJobs.get(key)!;
    if (title && !title.manual && title.question === question && title.status === "pending") {
      title.status = job.attempts >= 3 ? "failed" : "pending"; job.next = Date.now() + delayMs;
    }
  }
  async retryTitle(scope: FileScope) {
    const key = this.key(scope), title = this.titles.get(key);
    if (!title || title.manual || title.status !== "failed") return false;
    title.status = "pending"; this.titleJobs.set(key, { attempts: 0, next: 0 }); return true;
  }
  async finishTitle(scope: FileScope, question: string, value?: string) {
    const title = this.titles.get(this.key(scope));
    if (title && !title.manual && title.status === "pending" && title.question === question) { title.status = value ? "ready" : "failed"; if (value) title.title = value; }
  }
  async binding(scope: FileScope) { return this.bindings.get(this.key(scope)); }
  async discussion(scope: FileScope) { return structuredClone(this.discussions.get(this.key(scope))); }
  async checkpointDiscussion(request: WebRequest, state: DiscussionState) {
    const value = validateDiscussionCheckpoint(request, state), key = this.key(request);
    const saved = this.requests.get(key + request.requestId), current = this.discussions.get(key);
    if (!saved || saved.status !== "active" || saved.fingerprint !== request.fingerprint || saved.kind !== request.kind
      || saved.discussion?.version !== value.version || saved.expectedVersion !== request.expectedVersion) throw new WebError("REQUEST_CONFLICT", "请求记录不一致", 409);
    if (!current || current.version !== value.version || (current.pending && !isDeepStrictEqual(current.pending, value.pending))
      || ["searches", "reads", "elapsedMs"].some(name => (current[name as "searches"] ?? 0) > (value[name as "searches"] ?? 0))) {
      throw new WebError("DISCUSSION_CONFLICT", "讨论内容已经更新", 409);
    }
    this.discussions.set(key, structuredClone(value));
  }
  async request(scope: FileScope, requestId: string) { return structuredClone(this.requests.get(this.key(scope) + requestId)); }
  async latestRequest(scope: FileScope) {
    return structuredClone([...this.requests.values()].filter(item => this.key(item) === this.key(scope)).at(-1));
  }
  async interruptOrphans(scope: FileScope) {
    for (const request of this.requests.values()) if (this.key(request) === this.key(scope) && request.status === "active") request.status = "interrupted";
  }
  async handoff(previous: WebRequest, next: WebRequest) {
    const discussion = validateDiscussionWrite(next);
    const conflict = () => new WebError("REQUEST_CONFLICT", "请求记录不一致", 409);
    if (previous.discussion !== undefined || previous.expectedVersion !== undefined) throw conflict();
    if (previous.status !== "completed" || next.status !== "active" || this.key(previous) !== this.key(next) || previous.requestId === next.requestId
      || next.nextRequestId !== undefined || (previous.nextRequestId !== undefined && previous.nextRequestId !== next.requestId)) throw conflict();
    const previousKey = this.key(previous) + previous.requestId, nextKey = this.key(next) + next.requestId;
    const saved = this.requests.get(previousKey), successor = this.requests.get(nextKey);
    if (!saved || saved.fingerprint !== previous.fingerprint || saved.kind !== previous.kind || saved.discussion !== undefined || saved.expectedVersion !== undefined) throw conflict();
    if (saved.status === "completed" && saved.nextRequestId === next.requestId && terminalDataEqual(saved, previous)
      && successor?.fingerprint === next.fingerprint && successor.kind === next.kind) return;
    if (saved.status !== "active" || saved.nextRequestId !== undefined || successor
      || [...this.requests.values()].some(item => this.key(item) === this.key(next) && item.status === "active" && item.requestId !== previous.requestId)) throw conflict();
    if (discussion && this.discussions.get(this.key(next))?.version !== next.expectedVersion) throw new WebError("DISCUSSION_CONFLICT", "讨论内容已经更新", 409);
    if (discussion) this.discussions.set(this.key(next), structuredClone(discussion));
    // 先验证两个记录，再同步替换，模拟数据库单条语句的原子性。
    this.requests.set(previousKey, structuredClone({ ...previous, notices: previous.notices ?? {}, nextRequestId: next.requestId }));
    this.requests.set(nextKey, structuredClone({ ...next, notices: next.notices ?? {} }));
  }
  async claim(request: WebRequest) {
    const discussion = validateDiscussionWrite(request);
    const id = this.key(request) + request.requestId, previous = this.requests.get(id);
    if (previous) return { created: false, request: structuredClone(previous) };
    if (discussion && this.discussions.get(this.key(request))?.version !== request.expectedVersion) throw new WebError("DISCUSSION_CONFLICT", "讨论内容已经更新", 409);
    if ([...this.requests.values()].some(item => this.key(item) === this.key(request) && item.status === "active")) throw new WebError("SESSION_BUSY", "忙碌", 409);
    if (discussion) this.discussions.set(this.key(request), structuredClone(discussion));
    this.requests.set(id, structuredClone(request)); return { created: true, request };
  }
  async update(request: WebRequest) {
    const discussion = validateDiscussionWrite(request);
    const key = this.key(request) + request.requestId, previous = this.requests.get(key);
    if (!previous || previous.fingerprint !== request.fingerprint || previous.kind !== request.kind
      || (request.nextRequestId !== undefined && request.nextRequestId !== previous.nextRequestId)
      || (previous.status !== "active" && (previous.status !== request.status || !terminalDataEqual(previous, request)))) {
      throw new WebError("REQUEST_CONFLICT", "请求记录不一致", 409);
    }
    if (previous.status === "active") {
      if (discussion && request.status !== "active") {
        if (previous.discussion?.version !== request.expectedVersion || this.discussions.get(this.key(request))?.version !== request.expectedVersion) throw new WebError("DISCUSSION_CONFLICT", "讨论内容已经更新", 409);
        this.discussions.set(this.key(request), structuredClone(discussion));
      } else if (previous.discussion?.version !== discussion?.version || previous.expectedVersion !== request.expectedVersion) {
        throw new WebError("REQUEST_CONFLICT", "请求记录不一致", 409);
      }
    }
    this.requests.set(key, structuredClone({ ...request, notices: request.notices ?? {}, nextRequestId: previous.nextRequestId }));
  }
  async inputs(scope: FileScope) { return structuredClone(this.queued.get(this.key(scope)) ?? []); }
  async saveInputs(scope: FileScope, inputs: QueuedInput[]) { this.queued.set(this.key(scope), structuredClone(inputs)); }
  async parent(scope: FileScope) { return this.parents.get(this.key(scope)); }
  async close() {}
}
export async function webFixture(extra: Partial<ResearchSessionOptions> = {}, appOptions: Partial<WebAppOptions> = {}, port = 0) {
  const sessionStore = new MemorySessionStore(), files = new MemoryFileStore(), server = modelServer(), webStore = new MemoryWebStore();
  const selected = selection(); let resolves = 0, unavailable = false;
  const connection = (): PublicConnection => ({ ...selected.connection, keyConfigured: true, verifiedAt: new Date().toISOString(), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  const models: WebModels = {
    listPresets, listConnections: async () => [connection()], getDefaultConnection: async () => selected.connection.id,
    setDefaultConnection: async () => {}, deleteConnection: async () => {}, discoverModels: async () => ({ models: [] }),
    testConnection: async () => ({ streaming: true, toolRoundTrip: true }), saveConnection: async () => connection(),
    resolveSelection: async ownerId => { resolves++; if (unavailable) throw new WebError("MODEL_NOT_FOUND", "模型已删除", 404); return { ...structuredClone(selected), connection: { ...selected.connection, ownerId } }; },
    resolveBoundTrial: async () => selected,
  };
  const research = new ResearchSessionService({ store: sessionStore, files, network: server.network, ...extra });
  const web = await createWebApp({ authenticate: request => request.headers.authorization === "Bearer a" ? { ownerId: ownerA } : request.headers.authorization === "Bearer b" ? { ownerId: ownerB } : null,
    models, research, store: webStore, allowedOrigins: ["https://web.example"], ...appOptions });
  const address = await web.app.listen({ host: "127.0.0.1", port });
  const client = (user = "a") => new ConsensusClient({ baseUrl: address + "/api/v2", headers: () => ({ Authorization: `Bearer ${user}` }) });
  return { ...web, client, address, sessionStore, files, server, selected, models, webStore, research, resolves: () => resolves, removeModel: () => { unavailable = true; },
    close: async () => { await web.app.close(); await research.close(); } };
}
