import { Pool } from "pg";
import { z } from "zod";
import { KeyCipher } from "./crypto.js";
import { ModelError } from "./errors.js";
import { ModelRepository } from "./repository.js";
import { ModelService } from "./service.js";

export { ModelService } from "./service.js";
export { ModelError } from "./errors.js";
export type { ConnectionDraft, ModelSelection, PublicConnection, ResolvedConnection, SaveOptions } from "./types.js";

export function openModelService(env: NodeJS.ProcessEnv = process.env) {
  const cipher = new KeyCipher(env.MODEL_ENCRYPTION_KEY ?? "");
  if (!env.DATABASE_URL) throw new ModelError("MODEL_DATABASE_REQUIRED", "请配置独立模型数据库的 DATABASE_URL。");
  const limits = z.object({
    daily: z.coerce.number().int().positive(),
    minute: z.coerce.number().int().positive(),
  }).safeParse({
    daily: env.TRIAL_DAILY_REQUESTS ?? 45,
    minute: env.TRIAL_REQUESTS_PER_MINUTE ?? 18,
  });
  if (!limits.success) throw new ModelError("MODEL_CONFIG_INVALID", "平台体验额度必须为正整数。");
  const pool = new Pool({ connectionString: env.DATABASE_URL, max: 5, connectionTimeoutMillis: 10_000 });
  pool.on("error", () => console.error("MODEL_DATABASE_CONNECTION_ERROR"));
  const service = new ModelService(new ModelRepository(pool), cipher, {
    trial: {
      apiKey: env.TRIAL_OPENROUTER_API_KEY?.trim() ?? "",
      modelId: env.TRIAL_MODEL?.trim() ?? "",
      dailyRequests: limits.data.daily,
      requestsPerMinute: limits.data.minute,
    },
  });
  return { service, close: () => pool.end() };
}
