import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { type ResearchEvent, ResearchInput } from "@consensus/contracts";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import staticFiles from "@fastify/static";
import Fastify from "fastify";
import { ZodError, z } from "zod";
import { Auth } from "./auth.js";
import type { Repository } from "./db/repository.js";
import { exportMarkdown } from "./report-markdown.js";

export interface ApplicationServices {
  repo: Repository;
  origin: string;
  additionalOrigins?: readonly string[];
  webRoot?: string;
  secureCookies?: boolean;
  runtimeStatus(): Promise<unknown>;
  loginRuntime(): Promise<unknown>;
  enqueue(taskId: string, message?: string): Promise<void>;
  cancel(taskId: string): Promise<void>;
  proposeStrategy(rationale: string): Promise<unknown>;
  evaluateStrategy(id: string): Promise<unknown>;
  inspectEvaluation(id: string): Promise<unknown>;
  activateStrategy(id: string, runId: string): Promise<unknown>;
  mcp(request: unknown, reply: unknown): Promise<unknown>;
  exportPdf?(taskId: string): Promise<Buffer>;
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
  const allowedOrigins = new Set([
    services.origin,
    "http://localhost:4310",
    "http://127.0.0.1:4311",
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
    credentials: true,
  });
  await app.register(rateLimit, { max: 200, timeWindow: "1 minute" });
  const auth = new Auth(services.repo, services.secureCookies);
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ZodError) {
      return reply
        .code(400)
        .send({ error: "请求内容不符合要求", details: error.flatten() });
    }
    const code = (error as { statusCode?: number }).statusCode ?? 500;
    app.log.error(error);
    return reply.code(code).send({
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
        "/api/session",
        "/api/auth/setup",
        "/api/auth/login",
      ].includes(pathname) ||
      request.method === "OPTIONS"
    )
      return;
    if (!(await auth.valid(request)))
      return reply.code(401).send({ error: "请先登录" });
  });
  app.get("/api/health", async () => ({ status: "ok" }));
  app.get("/api/session", async (request) => ({
    authenticated: await auth.valid(request),
    setupRequired: !(await auth.configured()),
  }));
  const passwordSchema = z.object({
    password: z.string().min(12).max(128),
    transport: z.literal("bearer").optional(),
  });
  app.post(
    "/api/auth/setup",
    { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const { password, transport } = passwordSchema.parse(request.body);
      if (await auth.configured())
        return reply.code(409).send({ error: "已完成账号设置" });
      await auth.setup(password);
      const token = await auth.issue(reply, transport !== "bearer");
      return transport === "bearer"
        ? { authenticated: true, token }
        : { authenticated: true };
    },
  );
  app.post(
    "/api/auth/login",
    { config: { rateLimit: { max: 8, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const { password, transport } = passwordSchema.parse(request.body);
      if (!(await auth.verify(password)))
        return reply.code(401).send({ error: "密码不正确" });
      const token = await auth.issue(reply, transport !== "bearer");
      return transport === "bearer"
        ? { authenticated: true, token }
        : { authenticated: true };
    },
  );
  app.post("/api/auth/logout", async (request, reply) => {
    await auth.logout(request, reply);
    return { authenticated: false };
  });
  app.post("/api/auth/token", async (_request, reply) => ({
    token: await auth.issue(reply),
  }));
  app.get("/api/runtime", async () => services.runtimeStatus());
  app.post("/api/runtime/login", async () => services.loginRuntime());
  app.get("/api/research", async () => ({
    tasks: await services.repo.listTasks(),
  }));
  app.post("/api/research", async (request, reply) => {
    const input = ResearchInput.parse(request.body);
    const task = await services.repo.createTask(input);
    await services.repo.appendEvent(task.id, "message.user", {
      text: input.question,
    });
    await services.enqueue(task.id);
    return reply.code(201).send({ task });
  });
  app.get("/api/research/:id", async (request, reply) => {
    const { id } = z.object({ id: identifier }).parse(request.params);
    if (!(await services.repo.getTask(id)))
      return reply.code(404).send({ error: "研究任务不存在" });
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
    const docs = await services.repo.listEntities<
      import("@consensus/contracts").Evidence
    >(id, "evidence");
    const doc = docs.find((e) => e.id === evidenceId);
    return doc ?? reply.code(404).send({ error: "Evidence not found" });
  });
  app.get("/api/research/:id/messages", async (request, reply) => {
    const { id } = z.object({ id: identifier }).parse(request.params);
    if (!(await services.repo.getTask(id)))
      return reply.code(404).send({ error: "研究任务不存在" });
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
  app.post("/api/research/:id/messages", async (request, reply) => {
    const { id } = z.object({ id: identifier }).parse(request.params);
    const { message } = z
      .object({ message: z.string().trim().min(1).max(12000) })
      .parse(request.body);
    if (!(await services.repo.getTask(id)))
      return reply.code(404).send({ error: "研究任务不存在" });
    await services.repo.appendEvent(id, "message.user", { text: message });
    await services.enqueue(id, message);
    return { accepted: true };
  });
  app.post("/api/research/:id/cancel", async (request) => {
    const { id } = z.object({ id: identifier }).parse(request.params);
    await services.cancel(id);
    return { accepted: true };
  });
  app.post("/api/research/:id/resume", async (request) => {
    const { id } = z.object({ id: identifier }).parse(request.params);
    await services.enqueue(id, "继续未完成的研究，复用已有证据并检查缺口。");
    return { accepted: true };
  });
  app.get("/api/research/:id/events", async (request, reply) => {
    const { id } = z.object({ id: identifier }).parse(request.params);
    if (!(await services.repo.getTask(id)))
      return reply.code(404).send({ error: "研究任务不存在" });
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
        .send(bundle);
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
      .send(exportMarkdown(bundle));
  });
  app.get("/api/strategies", async () => ({
    strategies: await services.repo.listStrategies(),
  }));
  app.post("/api/strategies/propose", async (request) => {
    const { rationale } = z
      .object({ rationale: z.string().min(5).max(4000) })
      .parse(request.body);
    return services.proposeStrategy(rationale);
  });
  app.get("/api/strategies/:id/evaluations", async (request) => {
    const { id } = z.object({ id: z.string().max(100) }).parse(request.params);
    const { evaluationTaskset } = await import("./domain/index.js");
    return {
      runs: (
        await services.repo.listStrategyEvaluationRuns(
          evaluationTaskset.version,
        )
      ).filter((run) => run.candidateStrategyId === id),
    };
  });
  app.get("/api/evaluations/:id", async (request) => {
    const { id } = z.object({ id: identifier }).parse(request.params);
    return services.inspectEvaluation(id);
  });
  app.post("/api/strategies/:id/evaluate", async (request) => {
    const { id } = z.object({ id: z.string().max(100) }).parse(request.params);
    return services.evaluateStrategy(id);
  });
  app.post("/api/strategies/:id/activate", async (request) => {
    const { id } = z.object({ id: z.string().max(100) }).parse(request.params);
    const { runId } = z
      .object({ runId: z.string().uuid() })
      .parse(request.body);
    return services.activateStrategy(id, runId);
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
