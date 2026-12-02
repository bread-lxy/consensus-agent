import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  ConversationMessageInput,
  MessagePriority,
  ModelDiscoveryInput,
  ModelProviderInput,
  PlanContent,
  type ResearchEvent,
  ResearchInput,
} from "@consensus/contracts";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import staticFiles from "@fastify/static";
import Fastify from "fastify";
import { ZodError, z } from "zod";
import { Auth, Username } from "./auth.js";
import type { CodexConnectorBroker } from "./codex-connector/broker.js";
import { registerCodexConnectorRoutes } from "./codex-connector/routes.js";
import { ConversationService } from "./conversation.js";
import type { Repository } from "./db/repository.js";
import type { ChartService } from "./domain/chart.js";
import { ResearchNotebook } from "./domain/research.js";
import { registerEvolutionRoutes } from "./evolution/routes.js";
import type { EvolutionService } from "./evolution/service.js";
import type { ModelAccess } from "./model-access.js";
import type { ModelRegistry } from "./model-registry.js";
import { exportMarkdown } from "./report-markdown.js";
import { type ToolSettings, ToolSettingsInput } from "./tool-settings.js";

export interface ApplicationServices {
  codexConnector?: CodexConnectorBroker;
  evolution?: EvolutionService;
  evolutionPublicKey?: { protocol: string; key: string };
  repo: Repository;
  origin: string;
  additionalOrigins?: readonly string[];
  webRoot?: string;
  secureCookies?: boolean;
  runtimeStatus(ownerId?: string): Promise<unknown>;
  loginRuntime(): Promise<unknown>;
  enqueue(taskId: string, message?: string): Promise<void>;
  enqueueTitle?(taskId: string): Promise<void>;
  receive?(taskId: string): Promise<void>;
  cancel(taskId: string): Promise<void>;
  proposeStrategy(rationale: string, ownerId: string): Promise<unknown>;
  evaluateStrategy(id: string, ownerId: string): Promise<unknown>;
  inspectEvaluation(id: string, ownerId: string): Promise<unknown>;
  activateStrategy(
    id: string,
    runId: string,
    ownerId: string,
  ): Promise<unknown>;
  listStrategies?(ownerId: string): Promise<unknown[]>;
  listStrategyRuns?(id: string, ownerId: string): Promise<unknown[]>;
  mcp(request: unknown, reply: unknown): Promise<unknown>;
  exportPdf?(taskId: string): Promise<Buffer>;
  modelRegistry?: ModelRegistry;
  modelAccess?: ModelAccess;
  toolSettings?: ToolSettings;
  charts?: ChartService;
  ready?(): boolean;
  builtinModels?(
    ownerId?: string,
  ): Promise<import("./model-registry.js").BuiltinModel[]>;
}
const identifier = z.string().uuid();
export async function createApp(services: ApplicationServices) {
  const app = Fastify({
    logger: {
      level: process.env.NODE_ENV === "test" ? "silent" : "info",
      redact: [
        "req.headers.authorization",
        "req.headers.cookie",
        "password",
        "token",
      ],
    },
    bodyLimit: 1024 * 1024,
  });
  const localWebOrigin = ["localhost", "127.0.0.1", "[::1]"].includes(
    new URL(services.origin).hostname,
  );
  const allowedOrigins = new Set([
    services.origin,
    ...(localWebOrigin && process.env.NODE_ENV !== "production"
      ? ["http://localhost:4310", "http://127.0.0.1:4311"]
      : []),
    ...(services.additionalOrigins ?? []),
  ]);
  // Reject untrusted browser requests before CORS handles preflight responses.
  app.addHook("onRequest", async (request, reply) => {
    if (
      request.url.startsWith("/api/") &&
      request.headers.origin &&
      !allowedOrigins.has(request.headers.origin)
    ) {
      return reply.code(403).send({ error: "请求来源不受信任" });
    }
  });
  await app.register(cookie);
  await app.register(cors, {
    origin: [...allowedOrigins],
    methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    credentials: true,
  });
  await app.register(rateLimit, { max: 200, timeWindow: "1 minute" });
  const auth = new Auth(services.repo, services.secureCookies);
  const conversation = new ConversationService(services.repo);
  const receive = (id: string) =>
    services.receive?.(id) ?? services.enqueue(id);
  const currentAccount = async (request: Parameters<typeof auth.user>[0]) => {
    const user = await auth.user(request);
    if (!user) throw Object.assign(new Error("请先登录"), { statusCode: 401 });
    return user;
  };
  registerEvolutionRoutes(app, services.evolution, currentAccount);
  if (services.codexConnector)
    await registerCodexConnectorRoutes(
      app,
      services.codexConnector,
      currentAccount,
    );
  const ownedTask = async (
    request: Parameters<typeof auth.user>[0],
    id: string,
  ) => {
    const user = await currentAccount(request);
    const task = await services.repo.getTaskForOwner(id, user.id);
    if (!task)
      throw Object.assign(new Error("研究任务不存在"), { statusCode: 404 });
    return { user, task };
  };
  const assertModelSelection = async (
    ownerId: string,
    selection: ResearchInput["model"],
    taskId?: string,
  ) => {
    if (services.modelAccess)
      return services.modelAccess.assertSelectable(ownerId, selection, taskId);
    if (!selection || selection.mode === "auto") return;
    if (selection.source === "builtin") {
      const builtin = (await services.builtinModels?.())?.find(
        (model) =>
          model.providerId === selection.providerId &&
          model.id === selection.modelId,
      );
      if (!builtin || builtin.hasApiKey === false)
        throw Object.assign(new Error("所选内置模型尚未配置服务端 API Key"), {
          statusCode: 422,
        });
      return;
    }
    if (!services.modelRegistry)
      throw Object.assign(new Error("模型服务尚未配置"), { statusCode: 503 });
    await services.modelRegistry.assertSelectable(ownerId, selection);
  };
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ZodError) {
      return reply
        .code(400)
        .send({ error: "请求内容不符合要求", details: error.flatten() });
    }
    const code = (error as { statusCode?: number }).statusCode ?? 500;
    app.log.error(error);
    return reply.code(code).send({
      ...((error as { code?: string }).code
        ? { code: (error as { code?: string }).code }
        : {}),
      ...((error as { resetAt?: string }).resetAt
        ? { resetAt: (error as { resetAt?: string }).resetAt }
        : {}),
      error:
        code >= 500
          ? "操作失败，请查看任务记录或重试"
          : error instanceof Error
            ? error.message
            : "Invalid request",
    });
  });
  app.addHook("onRequest", async (request, reply) => {
    const pathname = request.url.split("?")[0] ?? "";
    if (!pathname.startsWith("/api/")) return;
    if (
      [
        "/api/health",
        "/api/ready",
        "/api/evolution/runner-key",
        "/api/session",
        "/api/auth/setup",
        "/api/auth/register",
        "/api/auth/claim",
        "/api/auth/login",
      ].includes(pathname) ||
      request.method === "OPTIONS"
    )
      return;
    if (!(await auth.valid(request)))
      return reply.code(401).send({ error: "请先登录" });
  });
  app.get("/api/health", async () => ({
    status: "ok",
    release:
      process.env.RENDER_GIT_COMMIT ??
      process.env.APP_RELEASE ??
      process.env.BUILD_GIT_COMMIT ??
      null,
    researchVersion: 2,
    modelConfigurationVersion: 2,
  }));
  app.get("/api/evolution/runner-key", async (_request, reply) => {
    if (!services.evolutionPublicKey)
      return reply.code(503).send({ error: "云端自进化服务尚未连接" });
    return services.evolutionPublicKey;
  });
  app.get("/api/ready", async (_request, reply) => {
    try {
      await services.repo.pool.query("SELECT 1");
      if (services.ready && !services.ready())
        return reply.code(503).send({ status: "starting" });
      return {
        status: "ready",
        database: true,
        queue: services.ready?.() ?? null,
      };
    } catch {
      return reply.code(503).send({ status: "unavailable" });
    }
  });
  app.get("/api/tool-settings", async (request) => {
    if (!services.toolSettings)
      throw Object.assign(new Error("研究工具服务尚未配置"), {
        statusCode: 503,
      });
    return services.toolSettings.get((await currentAccount(request)).id);
  });
  app.put("/api/tool-settings", async (request) => {
    if (!services.toolSettings)
      throw Object.assign(new Error("研究工具服务尚未配置"), {
        statusCode: 503,
      });
    return services.toolSettings.save(
      (await currentAccount(request)).id,
      ToolSettingsInput.parse(request.body),
    );
  });
  app.get("/api/research/:id/research-state", async (request) => {
    const { id } = z.object({ id: identifier }).parse(request.params);
    await ownedTask(request, id);
    return {
      ...(await new ResearchNotebook(services.repo).state(id)),
      investigations: await services.repo.listEntities(id, "investigations"),
      audits: await services.repo.listEntities(id, "claim_audits"),
      calculations: await services.repo.listEntities(id, "calculations"),
      usage: await services.repo.getSetting("execution-usage:" + id),
    };
  });
  app.get("/api/research/:id/figures/:figureId", async (request) => {
    const { id, figureId } = z
      .object({ id: identifier, figureId: identifier })
      .parse(request.params);
    await ownedTask(request, id);
    if (!services.charts)
      throw Object.assign(new Error("图表服务未配置"), { statusCode: 503 });
    return services.charts.get(id, figureId);
  });
  app.get(
    "/api/research/:id/figures/:figureId/image",
    async (request, reply) => {
      const { id, figureId } = z
        .object({ id: identifier, figureId: identifier })
        .parse(request.params);
      await ownedTask(request, id);
      if (!services.charts)
        throw Object.assign(new Error("图表服务未配置"), { statusCode: 503 });
      return reply
        .type("image/png")
        .header("Cache-Control", "private, no-store")
        .send(await services.charts.readImage(id, figureId));
    },
  );
  app.get("/api/session", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const user = await auth.user(request);
    return {
      authenticated: Boolean(user),
      user,
      setupRequired: !(await auth.configured()),
      legacyAvailable: await auth.legacyAvailable(),
    };
  });
  const credentialsSchema = z.object({
    username: Username,
    password: z.string().min(12).max(128),
    transport: z.literal("bearer").optional(),
  });
  for (const action of ["register", "setup", "login", "claim"] as const) {
    app.post(
      `/api/auth/${action}`,
      { config: { rateLimit: { max: 8, timeWindow: "1 minute" } } },
      async (request, reply) => {
        const { username, password, transport } = credentialsSchema.parse(
          request.body,
        );
        if (action === "setup" && (await auth.configured()))
          return reply
            .code(409)
            .send({ error: "已有账号，请登录或注册新账号" });
        const user =
          action === "login"
            ? await auth.verify(username, password)
            : action === "claim"
              ? await auth.claimLegacy(username, password)
              : await auth.register(username, password);
        if (!user) return reply.code(401).send({ error: "用户名或密码不正确" });
        const token = await auth.issue(reply, user.id, transport !== "bearer");
        return {
          authenticated: true,
          user,
          ...(transport === "bearer" ? { token } : {}),
        };
      },
    );
  }
  app.post("/api/auth/logout", async (request, reply) => {
    await auth.logout(request, reply);
    return { authenticated: false };
  });
  app.post("/api/auth/token", async (request, reply) => {
    const user = await auth.user(request);
    if (!user) return reply.code(401).send({ error: "请先登录" });
    return { token: await auth.issue(reply, user.id) };
  });
  app.get("/api/runtime", async (request) => {
    const user = await currentAccount(request);
    return services.runtimeStatus(user.id);
  });
  app.post("/api/runtime/login", async () => services.loginRuntime());
  app.get("/api/model-providers", async (request, reply) => {
    if (!services.modelRegistry)
      return reply.code(503).send({ error: "模型服务尚未配置" });
    const user = await currentAccount(request);
    return { providers: await services.modelRegistry.listProviders(user.id) };
  });
  app.get("/api/models", async (request, reply) => {
    if (!services.modelRegistry)
      return reply.code(503).send({ error: "模型服务尚未配置" });
    const user = await currentAccount(request);
    const builtins = (await services.builtinModels?.(user.id)) ?? [];
    return {
      models: await services.modelRegistry.models(user.id, builtins),
      ...(services.modelAccess
        ? {
            ...(await services.modelAccess.preferences(user.id)),
            auto: await services.modelAccess.auto(user.id),
          }
        : {}),
    };
  });
  app.put("/api/model-preferences", async (request, reply) => {
    if (!services.modelAccess)
      return reply.code(503).send({ error: "模型服务尚未配置" });
    const user = await currentAccount(request);
    const { defaultProviderId } = z
      .object({ defaultProviderId: z.string().min(1).max(160).nullable() })
      .parse(request.body);
    return services.modelAccess.setDefault(user.id, defaultProviderId);
  });
  app.post("/api/model-providers/discover", async (request, reply) => {
    if (!services.modelRegistry)
      return reply.code(503).send({ error: "模型服务尚未配置" });
    const user = await currentAccount(request);
    const body = ModelDiscoveryInput.omit({ apiKey: true })
      .extend({
        apiKey: z.string().max(4096).optional(),
        providerId: z.string().max(160).optional(),
      })
      .parse(request.body);
    const apiKey =
      body.apiKey ||
      (body.providerId
        ? await services.modelRegistry.apiKey(user.id, body.providerId)
        : null);
    if (!apiKey)
      return reply.code(422).send({ error: "请填写 API Key 后读取模型列表。" });
    return services.modelRegistry.discover(
      ModelDiscoveryInput.parse({ ...body, apiKey }),
    );
  });
  app.post("/api/model-providers/validate-and-save", async (request, reply) => {
    if (!services.modelRegistry)
      return reply.code(503).send({ error: "模型服务尚未配置" });
    const user = await currentAccount(request);
    const input = ModelProviderInput.parse(request.body);
    return reply
      .code(201)
      .send(await services.modelRegistry.validateAndSave(user.id, input));
  });
  app.post("/api/model-providers/:id/test", async (request, reply) => {
    if (!services.modelRegistry)
      return reply.code(503).send({ error: "模型服务尚未配置" });
    const { id } = z
      .object({ id: z.string().min(1).max(200) })
      .parse(request.params);
    const user = await currentAccount(request);
    return services.modelRegistry.retest(user.id, id);
  });
  app.patch("/api/model-providers/:id", async (request, reply) => {
    if (!services.modelRegistry)
      return reply.code(503).send({ error: "模型服务尚未配置" });
    const { id } = z
      .object({ id: z.string().min(1).max(200) })
      .parse(request.params);
    const body = z
      .object({
        enabled: z.boolean().optional(),
        name: z.string().trim().min(1).max(120).optional(),
        protocol: ModelProviderInput.shape.protocol.optional(),
        adapter: ModelProviderInput.shape.adapter,
        profile: ModelProviderInput.shape.profile,
        baseUrl: z.string().url().max(2000).optional(),
        fullUrl: z.boolean().optional(),
        modelId: z.string().trim().min(1).max(300).optional(),
        displayName: z.string().trim().max(160).optional(),
        apiKey: z.string().min(1).max(4096).optional(),
      })
      .refine((value) =>
        Object.values(value).some((item) => item !== undefined),
      )
      .parse(request.body);
    const user = await currentAccount(request);
    return { provider: await services.modelRegistry.update(user.id, id, body) };
  });
  app.delete("/api/model-providers/:id", async (request, reply) => {
    if (!services.modelRegistry)
      return reply.code(503).send({ error: "模型服务尚未配置" });
    const { id } = z
      .object({ id: z.string().min(1).max(200) })
      .parse(request.params);
    const user = await currentAccount(request);
    await services.modelRegistry.remove(user.id, id);
    return { deleted: true };
  });
  app.get("/api/research", async (request) => ({
    tasks: await services.repo.listTasks((await currentAccount(request)).id),
  }));
  app.post("/api/research", async (request, reply) => {
    const user = await currentAccount(request);
    const input = ResearchInput.parse(request.body);
    await assertModelSelection(user.id, input.model);
    const task = await services.repo.createTask(
      input,
      {
        interactionMode: "interactive",
        researchVersion: 2,
      },
      user.id,
    );
    await conversation.acceptMessage(task.id, {
      id: randomUUID(),
      content: input.question,
      priority: "immediate",
      model: input.model,
    });
    await services.enqueue(task.id);
    // Title recovery also covers a transient queue failure, without failing task creation.
    void services
      .enqueueTitle?.(task.id)
      .catch((error: unknown) => app.log.error(error));
    return reply.code(201).send({ task });
  });
  app.get("/api/research/:id", async (request, reply) => {
    const { id } = z.object({ id: identifier }).parse(request.params);
    await ownedTask(request, id);
    const bundle = await services.repo.getBundle(id);
    return {
      ...bundle,
      evidence: bundle.evidence.map((e) => ({ ...e, content: "" })),
    };
  });
  app.get("/api/research/:id/evidence/:evidenceId", async (request, reply) => {
    const { id, evidenceId } = z
      .object({ id: identifier, evidenceId: identifier })
      .parse(request.params);
    await ownedTask(request, id);
    const docs = await services.repo.listEntities<
      import("@consensus/contracts").Evidence
    >(id, "evidence");
    const doc = docs.find((e) => e.id === evidenceId);
    return doc ?? reply.code(404).send({ error: "Evidence not found" });
  });
  app.get("/api/research/:id/messages", async (request, reply) => {
    const { id } = z.object({ id: identifier }).parse(request.params);
    await ownedTask(request, id);
    const events = await services.repo.listMessages(id);
    return {
      messages: events
        .filter((e) => ["message.user", "message.assistant"].includes(e.type))
        .map((e) => ({
          role: e.type === "message.user" ? "user" : "assistant",
          content: e.data.text,
          createdAt: e.timestamp,
        })),
    };
  });
  app.get("/api/research/:id/conversation", async (request) => {
    const { id } = z.object({ id: identifier }).parse(request.params);
    await ownedTask(request, id);
    return conversation.state(id);
  });
  app.post("/api/research/:id/messages", async (request) => {
    const { id } = z.object({ id: identifier }).parse(request.params);
    const { user, task } = await ownedTask(request, id);
    const body = z
      .object({
        id: identifier.optional(),
        message: z.string(),
        priority: MessagePriority.optional(),
        selection: ConversationMessageInput.shape.selection,
        model: ConversationMessageInput.shape.model,
      })
      .parse(request.body);
    await assertModelSelection(user.id, body.model ?? task.modelSelection, id);
    const result = await conversation.acceptMessage(
      id,
      ConversationMessageInput.parse({
        ...body,
        id: body.id ?? randomUUID(),
        content: body.message,
        model: body.model,
      }),
    );
    if (result.changed) await receive(id);
    return { message: result.message, accepted: true };
  });
  app.patch("/api/research/:id/messages/:messageId", async (request) => {
    const { id, messageId } = z
      .object({ id: identifier, messageId: identifier })
      .parse(request.params);
    await ownedTask(request, id);
    const patch = z
      .object({
        priority: MessagePriority.optional(),
        status: z.literal("withdrawn").optional(),
      })
      .refine(
        (value) => value.priority !== undefined || value.status !== undefined,
      )
      .parse(request.body);
    const message = await conversation.updateMessage(id, messageId, patch);
    if (patch.priority === "immediate" && message.status !== "withdrawn")
      await receive(id);
    return { message };
  });
  app.post(
    "/api/research/:id/questions/:questionId/answers",
    async (request) => {
      const { id, questionId } = z
        .object({ id: identifier, questionId: identifier })
        .parse(request.params);
      await ownedTask(request, id);
      const input = z
        .object({
          submissionId: identifier,
          answers: z.record(z.string().trim().min(1).max(12000)),
        })
        .parse(request.body);
      const result = await conversation.answer(id, questionId, input);
      if (result.changed) await services.enqueue(id);
      return { question: result.question, accepted: true };
    },
  );
  app.put("/api/research/:id/plans/:planId", async (request) => {
    const { id, planId } = z
      .object({ id: identifier, planId: identifier })
      .parse(request.params);
    await ownedTask(request, id);
    const input = z
      .object({ version: z.number().int().positive(), content: PlanContent })
      .parse(request.body);
    return { plan: await conversation.editPlan(id, planId, input) };
  });
  app.post("/api/research/:id/plans/:planId/approve", async (request) => {
    const { id, planId } = z
      .object({ id: identifier, planId: identifier })
      .parse(request.params);
    await ownedTask(request, id);
    const { version } = z
      .object({ version: z.number().int().positive() })
      .parse(request.body);
    const result = await conversation.approvePlan(id, planId, version);
    if (result.changed) await services.enqueue(id);
    return { plan: result.plan, accepted: true };
  });
  app.get("/api/research/:id/deliveries/:deliveryId", async (request) => {
    const { id, deliveryId } = z
      .object({ id: identifier, deliveryId: identifier })
      .parse(request.params);
    await ownedTask(request, id);
    return conversation.getDelivery(id, deliveryId);
  });
  app.post("/api/research/:id/follow-up", async (request, reply) => {
    const { id } = z.object({ id: identifier }).parse(request.params);
    const { user, task: parent } = await ownedTask(request, id);
    const input = ResearchInput.parse(request.body);
    await assertModelSelection(user.id, input.model);
    const task = await services.repo.createTask(
      { ...input, language: input.language ?? parent.language },
      {
        researchVersion: 2,
        interactionMode: "interactive",
        parentTaskId: id,
      },
      user.id,
    );
    await conversation.acceptMessage(task.id, {
      id: randomUUID(),
      content: input.question,
      priority: "immediate",
      model: input.model,
    });
    await services.repo.appendEvent(id, "research.follow_up", {
      taskId: task.id,
      title: task.title,
    });
    await services.enqueue(task.id);
    // Title recovery also covers a transient queue failure, without failing task creation.
    void services
      .enqueueTitle?.(task.id)
      .catch((error: unknown) => app.log.error(error));
    return reply.code(201).send({ task });
  });
  app.post("/api/research/:id/cancel", async (request) => {
    const { id } = z.object({ id: identifier }).parse(request.params);
    await ownedTask(request, id);
    await services.cancel(id);
    return { accepted: true };
  });
  app.post("/api/research/:id/resume", async (request) => {
    const { id } = z.object({ id: identifier }).parse(request.params);
    await ownedTask(request, id);
    const state = await conversation.state(id);
    if (state.mode === "legacy") {
      await conversation.acceptMessage(id, {
        id: randomUUID(),
        content: "继续未完成的研究，复用已有证据；先确认我的需求与研究计划。",
        priority: "immediate",
      });
    }
    await services.enqueue(id);
    return { accepted: true };
  });
  app.get("/api/research/:id/events/:eventId", async (request, reply) => {
    const { id, eventId } = z
      .object({
        id: identifier,
        eventId: z.coerce.number().int().positive(),
      })
      .parse(request.params);
    await ownedTask(request, id);
    const events = await services.repo.listEvents(id, Math.max(0, eventId - 1));
    const event = events.find((item) => Number(item.id) === eventId);
    return event ?? reply.code(404).send({ error: "事件不存在" });
  });
  app.get("/api/research/:id/events", async (request, reply) => {
    const { id } = z.object({ id: identifier }).parse(request.params);
    await ownedTask(request, id);
    const { after } = z
      .object({ after: z.coerce.number().int().nonnegative().optional() })
      .parse(request.query);
    let cursor = after ?? Number(request.headers["last-event-id"] ?? 0);
    if (!Number.isSafeInteger(cursor) || cursor < 0) cursor = 0;
    for (const [name, value] of Object.entries(reply.getHeaders())) {
      if (value !== undefined) reply.raw.setHeader(name, value);
    }
    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    let closed = false,
      replaying = true;
    const buffered: ResearchEvent[] = [];
    const send = (event: ResearchEvent) => {
      if (closed || Number(event.id) <= cursor) return;
      cursor = Number(event.id);
      reply.raw.write(
        "id: " + event.id + "\ndata: " + JSON.stringify(event) + "\n\n",
      );
    };
    const listener = (event: ResearchEvent) => {
      if (replaying) buffered.push(event);
      else send(event);
    };
    services.repo.bus.on(id, listener);
    const heartbeat = setInterval(() => {
      if (!closed) reply.raw.write(": heartbeat\n\n");
    }, 15000);
    reply.raw.on("close", () => {
      closed = true;
      clearInterval(heartbeat);
      services.repo.bus.off(id, listener);
    });
    try {
      let batch: ResearchEvent[];
      do {
        batch = await services.repo.listEvents(id, cursor);
        for (const event of batch) send(event);
      } while (!closed && batch.length === 2000);
      replaying = false;
      for (const event of buffered) send(event);
    } catch {
      reply.raw.end();
    }
  });
  app.get("/api/research/:id/export", async (request, reply) => {
    const { id } = z.object({ id: identifier }).parse(request.params);
    await ownedTask(request, id);
    const { format } = z
      .object({
        format: z.enum(["markdown", "json", "csv", "pdf"]).default("markdown"),
      })
      .parse(request.query);
    const bundle = await services.repo.getBundle(id);
    if (format === "json")
      return reply
        .header(
          "Content-Disposition",
          'attachment; filename="research-' + id + '.json"',
        )
        .send({
          ...bundle,
          research: await new ResearchNotebook(services.repo).state(id),
          investigations: await services.repo.listEntities(
            id,
            "investigations",
          ),
          audits: await services.repo.listEntities(id, "claim_audits"),
          calculations: await services.repo.listEntities(id, "calculations"),
          figures: await services.repo.listEntities(id, "figures"),
        });
    if (format === "pdf") {
      if (!services.exportPdf)
        return reply.code(503).send({ error: "PDF 导出尚未就绪" });
      return reply
        .type("application/pdf")
        .header(
          "Content-Disposition",
          'attachment; filename="research-' + id + '.pdf"',
        )
        .send(await services.exportPdf(id));
    }
    if (format === "csv") {
      const cell = (value: string) => {
        const text = /^[\t\r\n]|^\s*[=+\-@]/.test(value) ? "'" + value : value;
        return '"' + text.replaceAll('"', '""') + '"';
      };
      const rows = [
        ["id", "title", "publisher", "publishedAt", "url", "sourceGroup"],
        ...bundle.evidence.map((e) => [
          e.id,
          e.title,
          e.publisher,
          e.publishedAt ?? "",
          e.url,
          e.sourceGroup,
        ]),
      ];
      return reply
        .type("text/csv; charset=utf-8")
        .header(
          "Content-Disposition",
          'attachment; filename="evidence-' + id + '.csv"',
        )
        .send("\uFEFF" + rows.map((r) => r.map(cell).join(",")).join("\r\n"));
    }
    return reply
      .type("text/markdown; charset=utf-8")
      .header(
        "Content-Disposition",
        'attachment; filename="research-' + id + '.md"',
      )
      .send(
        exportMarkdown(
          bundle,
          await services.charts?.exportAssets(id, bundle.task.reportMarkdown),
        ),
      );
  });
  app.get("/api/strategies", async (request) => ({
    strategies: services.listStrategies
      ? await services.listStrategies((await currentAccount(request)).id)
      : (await services.repo.listStrategies()).filter(
          (item) => item.status === "active",
        ),
  }));
  app.post("/api/strategies/propose", async (request) => {
    const { rationale } = z
      .object({ rationale: z.string().min(5).max(4000) })
      .parse(request.body);
    return services.proposeStrategy(
      rationale,
      (await currentAccount(request)).id,
    );
  });
  app.get("/api/strategies/:id/evaluations", async (request) => {
    const { id } = z.object({ id: z.string().max(100) }).parse(request.params);
    return {
      runs:
        (await services.listStrategyRuns?.(
          id,
          (
            await currentAccount(request)
          ).id,
        )) ?? [],
    };
  });
  app.get("/api/evaluations/:id", async (request) => {
    const { id } = z.object({ id: identifier }).parse(request.params);
    return services.inspectEvaluation(id, (await currentAccount(request)).id);
  });
  app.post("/api/strategies/:id/evaluate", async (request) => {
    const { id } = z.object({ id: z.string().max(100) }).parse(request.params);
    return services.evaluateStrategy(id, (await currentAccount(request)).id);
  });
  app.post("/api/strategies/:id/activate", async (request) => {
    const { id } = z.object({ id: z.string().max(100) }).parse(request.params);
    const { runId } = z
      .object({ runId: z.string().uuid() })
      .parse(request.body);
    return services.activateStrategy(
      id,
      runId,
      (await currentAccount(request)).id,
    );
  });
  app.route({
    method: ["GET", "POST", "DELETE"],
    url: "/mcp/:taskId",
    handler: (request, reply) => services.mcp(request, reply),
  });
  if (services.webRoot && existsSync(services.webRoot)) {
    await app.register(staticFiles, {
      root: resolve(services.webRoot),
      prefix: "/",
    });
    app.setNotFoundHandler((request, reply) =>
      request.url.startsWith("/api/")
        ? reply.code(404).send({ error: "接口不存在" })
        : reply.sendFile("index.html"),
    );
  }
  return app;
}
