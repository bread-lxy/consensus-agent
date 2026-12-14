import { randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import { fastifySSE } from "@fastify/sse";
import { z } from "zod";
import { CancelSchema, ChatSchema, ConnectionDraftSchema, CreateSessionSchema, StartResearchSchema, DecisionSchema, DiscoverySchema, Id, InputSchema, PreferencesSchema, ResumeSchema } from "@consensus/web-contracts";
import { OwnerId } from "../models/types.js";
import type { ResearchSessionService } from "../sessions/service.js";
import { WebCoordinator, type RunOptions, type WebModels } from "./coordinator.js";
import { publicError, WebError } from "./errors.js";
import type { RunStream } from "./events.js";
import type { WebStore } from "./store.js";
import { exportResearch } from "./exports.js";
import type { EvaluationService } from "../evaluation/service.js";
import { evaluationRoutes } from "../evaluation/routes.js";

export interface Identity { ownerId: string }
/** 由宿主验证登录凭据，返回数据库使用的稳定用户 UUID。 */
export type Authenticate = (request: FastifyRequest) => Identity | null | Promise<Identity | null>;
export interface WebAppOptions {
  authenticate: Authenticate; models: WebModels; research: ResearchSessionService; store: WebStore;
  allowedOrigins?: string[]; requestsPerMinute?: number;
  runOptions?: (ownerId: string) => RunOptions | Promise<RunOptions>;
  ready?: () => boolean;
  health?: () => import("@consensus/web-contracts").ServiceHealth;
  publicRoutes?: (app: FastifyInstance) => Promise<void>;
  apiRoutes?: (app: FastifyInstance, identity: (request: FastifyRequest) => Identity) => Promise<void>;
  trustProxyHops?: number;
  evaluations?: EvaluationService;
}
const SessionParams = z.object({ sessionId: Id.transform(value => value.toLowerCase()) });
const ConnectionParams = z.object({ connectionId: Id });
const MaterialParams = SessionParams.extend({ materialId: z.string().regex(/^m[1-9][0-9]*$/) });
const MaterialQuery = z.strictObject({ query: z.string().max(2000).default(""), kind: z.enum(["source", "search", "note", "calculation", "artifact"]).optional(),
  offset: z.coerce.number().int().min(0).max(100000).default(0), limit: z.coerce.number().int().min(1).max(100).default(20) });
const ReadQuery = z.strictObject({ startLine: z.coerce.number().int().min(1).max(1000000).default(1), limit: z.coerce.number().int().min(1).max(200).default(40) });

async function sendStream(reply: FastifyReply, stream: RunStream) {
  reply.header("Cache-Control", "private, no-cache, no-transform").header("X-Accel-Buffering", "no");
  reply.sse.keepAlive();
  const feed = stream.subscribe(() => reply.raw.destroy());
  const closed = new Promise<void>(resolve => reply.sse.onClose(() => { feed.close(); resolve(); }));
  const send = async (event: import("@consensus/web-contracts").WebEvent) => {
    if (!reply.sse.isConnected) return;
    // 库会等待 drain；连接中途关闭或长时间无法写入时，也必须结束等待。
    const timer = setTimeout(() => reply.raw.destroy(), 30_000);
    try { await Promise.race([reply.sse.send({ id: `${event.streamId}:${event.sequence}`, event: "consensus", data: event }), closed]); }
    finally { clearTimeout(timer); }
  };
  try {
    for (const event of feed.snapshot) {
      if (!reply.sse.isConnected) return;
      await send(event);
    }
    for await (const event of feed.queue) await send(event);
  } catch {
    // 连接断开或缓冲超限只移除订阅；取消操作必须调用独立接口。
  } finally { feed.close(); reply.sse.close(); }
}

export async function createWebApp(options: WebAppOptions) {
  if (typeof options.authenticate !== "function") throw new Error("必须提供可信的 authenticate 函数。");
  const origins = new Set((options.allowedOrigins ?? []).map(value => {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.origin !== value) throw new Error("allowedOrigins 必须是完整的 HTTP(S) Origin。");
    return value;
  }));
  const app = Fastify({ bodyLimit: 512 * 1024, requestTimeout: 30_000, connectionTimeout: 0,
    logger: false, genReqId: () => randomUUID(), trustProxy: options.trustProxyHops ? (_address, hop) => hop < options.trustProxyHops! : false });
  const users = new WeakMap<FastifyRequest, Identity>();
  const coordinator = new WebCoordinator(options.models, options.research, options.store, options.runOptions);
  const identity = (request: FastifyRequest) => users.get(request)!;
  const scope = (request: FastifyRequest) => ({ ownerId: identity(request).ownerId, sessionId: SessionParams.parse(request.params).sessionId });
  app.setErrorHandler((error, request, reply) => {
    const result = publicError(error, request.id);
    reply.code(result.status).send(result.body);
  });
  app.setNotFoundHandler((request, reply) => reply.code(404).send({ code: "NOT_FOUND", message: "接口不存在。", requestId: request.id }));
  app.addHook("onRequest", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store").header("X-Content-Type-Options", "nosniff");
    const origin = request.headers.origin;
    if (origin && !origins.has(origin)) throw new WebError("ORIGIN_FORBIDDEN", "当前网页来源未获授权。", 403);
  });
  await app.register(cors, { origin: [...origins], credentials: true, methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Authorization", "Content-Type", "Accept", "Last-Event-ID"], exposedHeaders: ["Content-Disposition"] });
  await app.register(fastifySSE, { heartbeatInterval: 15_000 });
  app.get("/health", async (_request, reply) => {
    const unavailable = options.store.signal?.aborted;
    return reply.code(unavailable ? 503 : 200).send({ status: unavailable ? "unavailable" : "ok" });
  });
  app.get("/api/health", async (_request, reply) => {
    const health = options.health?.() ?? { status: "ok", ready: true, commit: "development", protocolVersion: 1, search: false, calculations: false };
    return reply.code(health.status === "unavailable" ? 503 : 200).send(health);
  });
  app.get("/api/ready", async (_request, reply) => reply.code(options.ready?.() === false ? 503 : 200).send({ ready: options.ready?.() ?? true }));
  await options.publicRoutes?.(app);
  await app.register(async api => {
    api.addHook("onRequest", async (request, reply) => {
      const result = await options.authenticate(request);
      if (!result || !OwnerId.safeParse(result.ownerId).success) throw new WebError("UNAUTHORIZED", "请登录后访问。", 401);
      users.set(request, { ownerId: OwnerId.parse(result.ownerId) });
      if (options.ready?.() === false) {
        reply.header("Retry-After", "3");
        throw new WebError("WEB_STARTING", "服务正在启动或交接，请稍后重新连接。", 503);
      }
    });
    await api.register(rateLimit, { max: options.requestsPerMinute ?? 180, timeWindow: 60_000,
      hook: "preHandler", keyGenerator: request => identity(request).ownerId,
      errorResponseBuilder: request => ({ statusCode: 429, code: "WEB_RATE_LIMITED", message: "请求过于频繁，请稍后重试。", requestId: request.id }) });
    const models = options.models;
    await options.apiRoutes?.(api, identity);
    if (options.evaluations) evaluationRoutes(api, identity, options.evaluations);
    api.get("/models/presets", async () => models.listPresets());
    api.get("/models/connections", request => models.listConnections(identity(request).ownerId));
    api.get("/models/default", async request => ({ connectionId: await models.getDefaultConnection(identity(request).ownerId) }));
    api.get("/models/auto", request => models.autoStatus?.(identity(request).ownerId) ?? { available: false, source: "none", message: "模型状态暂不可用。" });
    api.put("/models/default", async request => {
      const input = z.strictObject({ connectionId: Id.nullable() }).parse(request.body);
      await models.setDefaultConnection(identity(request).ownerId, input.connectionId); return { connectionId: input.connectionId };
    });
    api.post("/models/discover", request => {
      const { input, connectionId } = z.strictObject({ input: DiscoverySchema, connectionId: Id.optional() }).parse(request.body);
      return models.discoverModels(identity(request).ownerId, input, connectionId);
    });
    api.post("/models/test", request => {
      const { draft, connectionId } = z.strictObject({ draft: ConnectionDraftSchema, connectionId: Id.optional() }).parse(request.body);
      return models.testConnection(identity(request).ownerId, draft, connectionId);
    });
    api.post("/models/connections", request => models.saveConnection(identity(request).ownerId, ConnectionDraftSchema.parse(request.body)));
    api.put("/models/connections/:connectionId", request => {
      const { draft, expectedUpdatedAt } = z.strictObject({ draft: ConnectionDraftSchema, expectedUpdatedAt: z.iso.datetime({ offset: true }) }).parse(request.body);
      return models.saveConnection(identity(request).ownerId, draft, { connectionId: ConnectionParams.parse(request.params).connectionId, expectedUpdatedAt });
    });
    api.patch("/models/connections/:connectionId/enabled", request => {
      const data = z.strictObject({ enabled: z.boolean(), expectedUpdatedAt: z.string().min(1).max(100) }).parse(request.body);
      if (!models.setConnectionEnabled) throw new WebError("NOT_AVAILABLE", "模型启停接口暂不可用。", 503);
      return models.setConnectionEnabled(identity(request).ownerId, ConnectionParams.parse(request.params).connectionId, data);
    });
    api.delete("/models/connections/:connectionId", async (request, reply) => {
      await models.deleteConnection(identity(request).ownerId, ConnectionParams.parse(request.params).connectionId); return reply.code(204).send();
    });
    api.post("/sessions", request => coordinator.create(identity(request).ownerId, CreateSessionSchema.parse(request.body)));
    api.post("/research", async (request, reply) => reply.code(201).send(await coordinator.startResearch(identity(request).ownerId, StartResearchSchema.parse(request.body))));
    api.get("/sessions/:sessionId", request => coordinator.view(scope(request)));
    api.get("/sessions/:sessionId/messages", request => coordinator.history(scope(request)));
    api.get("/sessions/:sessionId/results", request => coordinator.results(scope(request)));
    api.get("/sessions/:sessionId/notebook", request => coordinator.notebook(scope(request)));
    api.post("/sessions/:sessionId/title/retry", request => coordinator.retryTitle(scope(request)));
    api.get("/sessions/:sessionId/inputs", request => coordinator.inputs(scope(request)));
    api.post("/sessions/:sessionId/inputs", request => coordinator.submitInput(scope(request), InputSchema.parse(request.body)));
    api.put("/sessions/:sessionId/inputs/:inputId", request => {
      const { inputId } = SessionParams.extend({ inputId: Id }).parse(request.params);
      return coordinator.changeInput(scope(request), inputId, z.strictObject({ action: z.enum(["cancel", "promote"]) }).parse(request.body).action);
    });
    api.get("/sessions/:sessionId/export", async (request, reply) => {
      const { format, messageId, documentId } = z.strictObject({ format: z.enum(["markdown", "json", "csv"]), messageId: z.string().regex(/^m[0-9]+$/).optional(), documentId: z.string().regex(/^(?:answer:m[0-9]+|material:m[1-9][0-9]*)$/).optional() }).refine(value => !(value.messageId && value.documentId), "选择一个结果版本").parse(request.query);
      const data = exportResearch(await coordinator.results(scope(request)), await coordinator.workspace(scope(request)), format, messageId, documentId);
      return reply.type(data.type).header("Content-Disposition", `attachment; filename="${data.name}"`).send(data.body);
    });
    api.get("/sessions/:sessionId/events", { sse: "manual" }, async (request, reply) => {
      const { requestId } = z.strictObject({ requestId: Id.optional() }).parse(request.query);
      await sendStream(reply, await coordinator.events(scope(request), requestId));
    });
    api.post("/chat", { sse: "manual" }, async (request, reply) => {
      const input = ChatSchema.parse(request.body);
      await sendStream(reply, await coordinator.start({ ownerId: identity(request).ownerId, sessionId: input.sessionId.toLowerCase() }, input.requestId, { kind: "chat", message: input.message, discussion: input.discussion }));
    });
    api.post("/sessions/:sessionId/resume", { sse: "manual" }, async (request, reply) => {
      const input = ResumeSchema.parse(request.body);
      await sendStream(reply, await coordinator.start(scope(request), input.requestId, { kind: "resume", runId: input.runId }));
    });
    api.post("/sessions/:sessionId/compact", { sse: "manual" }, async (request, reply) => {
      const input = z.strictObject({ requestId: Id }).parse(request.body);
      await sendStream(reply, await coordinator.start(scope(request), input.requestId, { kind: "compact" }));
    });
    api.post("/sessions/:sessionId/cancel", request => {
      const input = CancelSchema.parse(request.body); return coordinator.cancel(scope(request), input.requestId, input.runId);
    });
    api.get("/sessions/:sessionId/approvals", async request => (await coordinator.view(scope(request))).approvals);
    api.post("/sessions/:sessionId/approvals/:approvalId", request => {
      const input = DecisionSchema.parse(request.body), { approvalId } = SessionParams.extend({ approvalId: Id }).parse(request.params);
      return coordinator.decide(scope(request), approvalId, input.approved, input.grantedLimit);
    });
    api.get("/preferences", request => options.research.options.store.getPreferences(identity(request).ownerId));
    api.put("/preferences", async request => {
      await options.research.setPreferences(identity(request).ownerId, PreferencesSchema.parse(request.body));
      return options.research.options.store.getPreferences(identity(request).ownerId);
    });
    api.get("/sessions/:sessionId/materials", async request => {
      const input = MaterialQuery.parse(request.query), workspace = await coordinator.workspace(scope(request));
      if (/^m[1-9][0-9]*$/.test(input.query.trim())) {
        const item = workspace.exportRecoveryState().materials.find(item => item.id === input.query.trim() && (!input.kind || item.kind === input.kind));
        return { matches: item && input.offset === 0 ? [{ ...workspace.describe(workspace.get(item.id)), line: 1, excerpt: item.text.slice(0, 1000) }] : [], total: item ? 1 : 0, next_offset: null, search_scope: "材料编号" };
      }
      return workspace.search(input.query, input.kind, input.offset, input.limit);
    });
    api.get("/sessions/:sessionId/materials/:materialId", async request => {
      const input = ReadQuery.parse(request.query), workspace = await coordinator.workspace(scope(request));
      return workspace.readContent(MaterialParams.parse(request.params).materialId, input.startLine, input.limit);
    });
    api.get("/sessions/:sessionId/materials/:materialId/download", async (request, reply) => {
      const workspace = await coordinator.workspace(scope(request)), material = workspace.get(MaterialParams.parse(request.params).materialId);
      const bytes = material.file ? await workspace.readFile(material) : Buffer.from(material.text);
      // 始终下载，文件内容不会以本站网页执行；对象存储路径保留在服务端。
      const filename = encodeURIComponent(material.file?.name ?? `${material.id}.${material.kind === "note" ? "md" : "txt"}`).replaceAll("'", "%27");
      return reply.header("Content-Type", "application/octet-stream").header("Content-Disposition", `attachment; filename="download"; filename*=UTF-8''${filename}`)
        .header("Content-Length", bytes.byteLength).send(Buffer.from(bytes));
    });
    api.get("/sessions/:sessionId/materials/:materialId/text", async (request, reply) => {
      const workspace = await coordinator.workspace(scope(request)), material = workspace.get(MaterialParams.parse(request.params).materialId);
      // 复制来源正文时读取已提取的文本；原始 HTML 文件仍由下载接口提供。
      const text = material.kind === "artifact" && material.file && !material.mediaType?.startsWith("image/")
        ? new TextDecoder().decode(await workspace.readFile(material)) : material.text;
      return reply.type("text/plain; charset=utf-8").send(text);
    });
  }, { prefix: "/api/v2" });
  app.addHook("preClose", async () => { await Promise.all([options.evaluations?.close(), coordinator.close()]); });
  app.addHook("onReady", async () => { options.evaluations?.start(() => options.ready?.() !== false && !coordinator.busy); });
  app.addHook("onReady", async () => { coordinator.startTitles(); });
  return { app, coordinator };
}
