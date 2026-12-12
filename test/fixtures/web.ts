import { createWebApp, type WebAppOptions } from "../../src/web/app.js";
import { provisionalTitle, type ModelBinding, type WebRequest, type WebStore, type ResearchCreation } from "../../src/web/store.js";
import { WebError } from "../../src/web/errors.js";
import type { FileScope } from "../../src/research/file-store.js";
import { MemoryFileStore } from "../../src/research/file-store.js";
import { ResearchSessionService, type ResearchSessionOptions } from "../../src/sessions/service.js";
import { MemorySessionStore } from "./session-store.js";
import { modelServer, selection, ownerA, ownerB } from "./model-server.js";
import { ConsensusClient } from "@consensus/web-client";
import type { WebModels } from "../../src/web/coordinator.js";
import type { PublicConnection } from "../../src/models/types.js";
import { listPresets } from "../../src/models/catalog.js";

export class MemoryWebStore implements WebStore {
  readonly bindings = new Map<string, ModelBinding>(); readonly requests = new Map<string, WebRequest>();
  readonly creations = new Map<string, { sessionId: string; fingerprint: string }>();
  readonly titles = new Map<string, { question?: string; title: string; status: string; manual: boolean }>();
  key(scope: FileScope) { return JSON.stringify([scope.ownerId, scope.sessionId]); }
  async start() { for (const request of this.requests.values()) if (request.status === "active") request.status = "interrupted"; }
  async bind(scope: FileScope, binding: ModelBinding, creation?: ResearchCreation) {
    this.bindings.set(this.key(scope), structuredClone(binding));
    if (creation) this.creations.set(scope.ownerId + creation.requestId, { sessionId: scope.sessionId, fingerprint: creation.fingerprint });
    this.titles.set(this.key(scope), { question: creation?.question, title: creation?.title ?? (creation ? provisionalTitle(creation.question) : "新研究"),
      status: creation && !creation.title ? "pending" : "ready", manual: !creation || Boolean(creation.title) });
  }
  async createdResearch(ownerId: string, requestId: string) { return this.creations.get(ownerId + requestId); }
  async pendingTitle(scope: FileScope) { const title = this.titles.get(this.key(scope)); return title?.status === "pending" && !title.manual ? title.question : undefined; }
  async finishTitle(scope: FileScope, question: string, value?: string) {
    const title = this.titles.get(this.key(scope));
    if (title && !title.manual && title.status === "pending" && title.question === question) { title.status = value ? "ready" : "failed"; if (value) title.title = value; }
  }
  async binding(scope: FileScope) { return this.bindings.get(this.key(scope)); }
  async request(scope: FileScope, requestId: string) { return structuredClone(this.requests.get(this.key(scope) + requestId)); }
  async claim(request: WebRequest) {
    const id = this.key(request) + request.requestId, previous = this.requests.get(id);
    if (previous) return { created: false, request: structuredClone(previous) };
    if ([...this.requests.values()].some(item => this.key(item) === this.key(request) && item.status === "active")) throw new WebError("SESSION_BUSY", "忙碌", 409);
    this.requests.set(id, structuredClone(request)); return { created: true, request };
  }
  async update(request: WebRequest) { this.requests.set(this.key(request) + request.requestId, structuredClone(request)); }
  async close() {}
}
export async function webFixture(extra: Partial<ResearchSessionOptions> = {}, appOptions: Partial<WebAppOptions> = {}) {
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
  const address = await web.app.listen({ host: "127.0.0.1", port: 0 });
  const client = (user = "a") => new ConsensusClient({ baseUrl: address + "/api/v2", headers: () => ({ Authorization: `Bearer ${user}` }) });
  return { ...web, client, address, sessionStore, files, server, selected, models, webStore, research, resolves: () => resolves, removeModel: () => { unavailable = true; },
    close: async () => { await web.app.close(); await research.close(); } };
}
