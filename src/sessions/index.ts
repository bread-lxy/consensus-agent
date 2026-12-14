import { Pool } from "pg";
import { S3Client } from "@aws-sdk/client-s3";
import { loadResearchConfig } from "../research/config.js";
import { PostgresSessionStore } from "./postgres.js";
import { S3FileStore } from "./s3-files.js";
import { ResearchSessionService, type ResearchSessionOptions } from "./service.js";
import { cleanupAbandonedSandboxes } from "./maintenance.js";

export { ResearchSessionService, ResearchSession, type ResearchSessionOptions, type ResearchSessionEvent } from "./service.js";
export { PostgresSessionStore } from "./postgres.js";
export { S3FileStore } from "./s3-files.js";
export { cleanupAbandonedSandboxes } from "./maintenance.js";
export { SessionError, type RunLimits, type RunState, type Approval, type SessionStore } from "./types.js";
export type { ToolPolicy, PolicyDecision } from "./control.js";
export type { UserPreferences } from "../extensions/request-context.js";

/** 配置仅由可信服务端提供；此入口不读取个人 Pi 或 AWS 配置文件。 */
export function openResearchSessionService(env: NodeJS.ProcessEnv = process.env, options: Pick<ResearchSessionOptions, "policy" | "approvalTimeoutMs" | "researchDependencies" | "resolveResearch"> & { maintenanceEnabled?: () => boolean } = {}) {
  if (!env.DATABASE_URL || !env.RESEARCH_S3_BUCKET || !env.RESEARCH_S3_ACCESS_KEY_ID || !env.RESEARCH_S3_SECRET_ACCESS_KEY) {
    throw new Error("请配置 DATABASE_URL 与 RESEARCH_S3_BUCKET、RESEARCH_S3_ACCESS_KEY_ID、RESEARCH_S3_SECRET_ACCESS_KEY。");
  }
  if (env.RESEARCH_S3_ENDPOINT) {
    const endpoint = new URL(env.RESEARCH_S3_ENDPOINT);
    if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw new Error("对象存储地址必须是没有凭据和查询参数的 HTTP(S) 地址。");
  }
  const maxOpenSessions = Number(env.RESEARCH_MAX_OPEN_SESSIONS ?? 10);
  if (!Number.isSafeInteger(maxOpenSessions) || maxOpenSessions < 1 || maxOpenSessions > 100) throw new Error("RESEARCH_MAX_OPEN_SESSIONS 必须是 1 至 100 的整数。");
  const research = loadResearchConfig(env);
  // 会话租约各占用一个连接，另留十个连接给状态写入及后台任务。
  const pool = new Pool({ connectionString: env.DATABASE_URL, max: maxOpenSessions + 10, connectionTimeoutMillis: 10_000, statement_timeout: 10_000, query_timeout: 15_000 });
  pool.on("error", () => console.error("RESEARCH_DATABASE_CONNECTION_ERROR"));
  const client = new S3Client({
    region: env.RESEARCH_S3_REGION ?? "us-east-1", endpoint: env.RESEARCH_S3_ENDPOINT,
    forcePathStyle: env.RESEARCH_S3_FORCE_PATH_STYLE === "true", maxAttempts: 2,
    requestChecksumCalculation: "WHEN_REQUIRED", responseChecksumValidation: "WHEN_REQUIRED",
    credentials: { accessKeyId: env.RESEARCH_S3_ACCESS_KEY_ID, secretAccessKey: env.RESEARCH_S3_SECRET_ACCESS_KEY, sessionToken: env.RESEARCH_S3_SESSION_TOKEN },
  });
  const store = new PostgresSessionStore(pool), files = new S3FileStore(client, env.RESEARCH_S3_BUCKET, store);
  const { maintenanceEnabled, ...serviceOptions } = options;
  const service = new ResearchSessionService({ ...serviceOptions, store, files, research, maxOpenSessions });
  let maintenance: Promise<unknown> | undefined;
  const maintain = () => maintenance ??= Promise.all([files.cleanupIncomplete(), cleanupAbandonedSandboxes(store, research.sandbox)])
    .finally(() => { maintenance = undefined; });
  const timer = setInterval(() => { if (maintenanceEnabled?.() !== false) void maintain().catch(() => console.error("RESEARCH_MAINTENANCE_FAILED")); }, 60_000);
  timer.unref();
  return { service, files, maintain, objects: { client, bucket: env.RESEARCH_S3_BUCKET }, close: async () => {
    clearInterval(timer); await service.close(); await maintenance?.catch(() => {}); client.destroy(); await pool.end();
  } };
}
