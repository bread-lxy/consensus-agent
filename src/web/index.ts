import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { Pool } from "pg";
import { z } from "zod";
import { openModelService } from "../models/index.js";
import { KeyCipher } from "../models/crypto.js";
import { openResearchSessionService } from "../sessions/index.js";
import { createWebApp, type Authenticate } from "./app.js";
import type { RunOptions } from "./coordinator.js";
import { PostgresWebStore } from "./store.js";
import { AccountService } from "./auth.js";
import { ProductService } from "./product.js";
import { migrateWeb } from "./migrations.js";
import { acquireExecution, searchTransport } from "./lifecycle.js";
import { ResearchToolService } from "./tool-settings.js";
import { EvaluationService } from "../evaluation/service.js";
import { loadResearchConfig } from "../research/config.js";

export { createWebApp, type Authenticate, type Identity, type WebAppOptions } from "./app.js";
export { WebError } from "./errors.js";
export type { RunOptions } from "./coordinator.js";

export async function startWebServer(env: NodeJS.ProcessEnv = process.env) {
  const port = z.coerce.number().int().min(1).max(65535).parse(env.WEB_PORT ?? env.PORT ?? 3001);
  const requestsPerMinute = z.coerce.number().int().min(1).max(100000).parse(env.WEB_REQUESTS_PER_MINUTE ?? 180);
  const trustProxyHops = z.coerce.number().int().min(0).max(5).parse(env.WEB_TRUST_PROXY_HOPS ?? 0);
  const models = openModelService(env);
  const pool = new Pool({ connectionString: env.DATABASE_URL, max: 5, connectionTimeoutMillis: 10_000, statement_timeout: 10_000, query_timeout: 15_000 });
  pool.on("error", () => console.error("WEB_DATABASE_CONNECTION_ERROR"));
  const store = new PostgresWebStore(pool), accounts = new AccountService(pool, env.COOKIE_SECURE !== "false");
  const product = new ProductService(pool, models.service, new KeyCipher(env.MODEL_ENCRYPTION_KEY ?? ""));
  const researchTools = new ResearchToolService(pool, new KeyCipher(env.MODEL_ENCRYPTION_KEY ?? ""), loadResearchConfig(env));
  const stop = new AbortController();
  let ready = false, acquisition = Promise.resolve();
  let research: ReturnType<typeof openResearchSessionService> | undefined;
  let web: Awaited<ReturnType<typeof createWebApp>> | undefined, closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    ready = false; stop.abort();
    await acquisition.catch(() => {});
    const results: PromiseSettledResult<unknown>[] = await Promise.allSettled([web?.app.close()]);
    results.push(...await Promise.allSettled([research?.close()]));
    results.push(...await Promise.allSettled([store.close()]));
    results.push(...await Promise.allSettled([pool.end(), models.close()]));
    if (results.some(result => result.status === "rejected")) throw new Error("Web 服务关闭时发生资源释放错误。");
  })();
  try {
    let authenticate: Authenticate = async request => { const user = await accounts.user(request); return user ? { ownerId: user.id } : null; };
    let runOptions: ((ownerId: string) => RunOptions | Promise<RunOptions>) | undefined;
    if (env.WEB_AUTH_MODULE) {
      if (!isAbsolute(env.WEB_AUTH_MODULE)) throw new Error("WEB_AUTH_MODULE 必须是绝对路径。");
      const auth = await import(pathToFileURL(env.WEB_AUTH_MODULE).href) as { authenticate?: Authenticate; runOptions?: typeof runOptions };
      if (typeof auth.authenticate !== "function" || (auth.runOptions !== undefined && typeof auth.runOptions !== "function")) throw new Error("认证模块必须导出 authenticate。");
      authenticate = auth.authenticate; runOptions = auth.runOptions;
    }
    research = openResearchSessionService(env, { maintenanceEnabled: () => ready, resolveResearch: ownerId => researchTools.resolve(ownerId),
      researchDependencies: { network: { serviceFetch: searchTransport(env.SEARXNG_BASE_URL, env.SEARXNG_API_KEY) } } });
    if (env.WEB_MIGRATE_ON_START !== "false") { await migrateWeb(pool); await product.stageLegacyModels(env.MODEL_SECRET ?? env.MCP_SECRET); await researchTools.stageLegacy(env.MODEL_SECRET ?? env.MCP_SECRET); }
    const isReady = () => ready && !stop.signal.aborted && !store.signal.aborted;
    const evaluations = new EvaluationService({ pool, models: models.service, tools: researchTools, objects: research.objects,
      commit: env.RENDER_GIT_COMMIT ?? env.APP_COMMIT ?? "development",
      searchNetwork: { serviceFetch: searchTransport(env.SEARXNG_BASE_URL, env.SEARXNG_API_KEY) } });
    web = await createWebApp({ authenticate, evaluations, runOptions: async ownerId => researchTools.runOptions(ownerId, await runOptions?.(ownerId)), models: models.service, research: research.service, store, requestsPerMinute,
      trustProxyHops, ready: isReady,
      health: () => ({ status: stop.signal.aborted || store.signal.aborted ? "unavailable" : isReady() ? "ok" : "standby", ready: isReady(),
        commit: env.RENDER_GIT_COMMIT ?? env.APP_COMMIT ?? "development", protocolVersion: 1,
        search: Boolean(research?.service.options.research?.search), calculations: Boolean(research?.service.options.research?.sandbox) }),
      publicRoutes: env.WEB_AUTH_MODULE ? undefined : app => accounts.routes(app),
      apiRoutes: async (api, identity) => { await product.routes(api, identity); researchTools.routes(api, identity); },
      allowedOrigins: (env.WEB_ALLOWED_ORIGINS ?? env.WEB_ORIGINS ?? env.WEB_ORIGIN)?.split(",").map(value => value.trim()).filter(Boolean) });
    store.signal.addEventListener("abort", () => { void close().catch(() => console.error("WEB_SHUTDOWN_FAILED")); }, { once: true });
    if (env.WEB_STANDBY !== "true") { await store.start(); ready = true; }
    const address = await web.app.listen({ port, host: env.WEB_HOST ?? env.HOST ?? "127.0.0.1" });
    if (env.WEB_STANDBY === "true") acquisition = acquireExecution(store, stop.signal, () => { ready = true; })
      .catch(() => { console.error("WEB_EXECUTION_START_FAILED"); void close().catch(() => console.error("WEB_SHUTDOWN_FAILED")); });
    return { ...web, address, close };
  } catch (error) { await close(); throw error; }
}
