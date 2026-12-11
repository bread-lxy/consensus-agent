import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { Pool } from "pg";
import { z } from "zod";
import { openModelService } from "../models/index.js";
import { openResearchSessionService } from "../sessions/index.js";
import { createWebApp, type Authenticate } from "./app.js";
import type { RunOptions } from "./coordinator.js";
import { PostgresWebStore } from "./store.js";

export { createWebApp, type Authenticate, type Identity, type WebAppOptions } from "./app.js";
export { WebError } from "./errors.js";
export type { RunOptions } from "./coordinator.js";

/** 启动时加载可信代码；HTTP 请求不能指定认证模块、网络依赖或运行预算。 */
export async function startWebServer(env: NodeJS.ProcessEnv = process.env) {
  if (!env.WEB_AUTH_MODULE || !isAbsolute(env.WEB_AUTH_MODULE)) throw new Error("WEB_AUTH_MODULE 必须指向实现 authenticate 的服务端模块绝对路径。");
  const auth = await import(pathToFileURL(env.WEB_AUTH_MODULE).href) as { authenticate?: Authenticate; runOptions?: (ownerId: string) => RunOptions | Promise<RunOptions> };
  if (typeof auth.authenticate !== "function" || (auth.runOptions !== undefined && typeof auth.runOptions !== "function")) throw new Error("认证模块必须导出 authenticate，可选导出 runOptions。");
  const port = z.coerce.number().int().min(1).max(65535).parse(env.WEB_PORT ?? 3001);
  const requestsPerMinute = z.coerce.number().int().min(1).max(100000).parse(env.WEB_REQUESTS_PER_MINUTE ?? 180);
  const models = openModelService(env);
  let research: ReturnType<typeof openResearchSessionService> | undefined;
  const pool = new Pool({ connectionString: env.DATABASE_URL, max: 5, connectionTimeoutMillis: 10_000, statement_timeout: 10_000, query_timeout: 15_000 });
  pool.on("error", () => console.error("WEB_DATABASE_CONNECTION_ERROR"));
  const store = new PostgresWebStore(pool);
  let web: Awaited<ReturnType<typeof createWebApp>> | undefined, closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    const results: PromiseSettledResult<unknown>[] = await Promise.allSettled([web?.app.close()]);
    results.push(...await Promise.allSettled([research?.close()]));
    results.push(...await Promise.allSettled([store.close()]));
    results.push(...await Promise.allSettled([pool.end(), models.close()]));
    if (results.some(result => result.status === "rejected")) throw new Error("Web 服务关闭时发生资源释放错误。");
  })();
  try {
    await store.start();
    research = openResearchSessionService(env);
    web = await createWebApp({ authenticate: auth.authenticate, runOptions: auth.runOptions, models: models.service,
      research: research.service, store, requestsPerMinute, allowedOrigins: env.WEB_ALLOWED_ORIGINS?.split(",").map(value => value.trim()).filter(Boolean) });
    store.signal.addEventListener("abort", () => { void close().catch(() => console.error("WEB_SHUTDOWN_FAILED")); }, { once: true });
    store.signal.throwIfAborted();
    const address = await web.app.listen({ port, host: env.WEB_HOST ?? "127.0.0.1" });
    return { ...web, address, close };
  } catch (error) { await close(); throw error; }
}
