import { resolve } from "node:path";
import { config as dotenv } from "dotenv";
import { z } from "zod";

export const projectRoot = resolve(import.meta.dirname, "../../..");

dotenv({
  path: process.env.CONSENSUS_ENV_FILE ?? resolve(projectRoot, ".env"),
  quiet: true,
});

const webOrigin = z
  .string()
  .url()
  .refine((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && url.origin === value;
  }, "Expected an exact HTTP(S) origin without credentials, path or query");
const positiveInteger = z.coerce.number().int().positive().safe();
const Env = z.object({
  DATABASE_URL: z.string().min(1),
  DATA_DIR: z
    .string()
    .default(
      process.platform === "win32" ? resolve(projectRoot, "data") : "/data",
    ),
  HOST: z.string().default("127.0.0.1"),
  PORT: z.coerce.number().default(4311),
  WEB_ORIGIN: webOrigin.default("http://127.0.0.1:4310"),
  WEB_ORIGINS: z
    .string()
    .default("")
    .transform((value) =>
      value
        .split(",")
        .map((origin) => origin.trim())
        .filter(Boolean),
    )
    .pipe(z.array(webOrigin)),
  COOKIE_SECURE: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
  MCP_SECRET: z.string().min(32),
  MODEL_SECRET: z.string().min(32).optional(),
  EVOLUTION_RUNNER_URL: webOrigin.optional(),
  CODEX_CONNECTOR_PUBLIC_ORIGIN: webOrigin.optional(),
  RENDER_EXTERNAL_URL: webOrigin.optional(),
  MODEL: z.string().optional(),
  MODEL_API_KEY: z.string().optional(),
  MODEL_BASE_URL: z.string().url().default("https://api.openai.com/v1"),
  MODEL_PROTOCOL: z
    .enum(["openai_compatible", "anthropic_messages"])
    .default("openai_compatible"),
  MODEL_PROVIDER_NAME: z.string().min(1).default("Server provider"),
  BUILTIN_MODELS: z.string().default("gpt-4.1-mini"),
  TRIAL_OPENROUTER_API_KEY: z.string().optional(),
  TRIAL_MODEL: z.string().default("nvidia/nemotron-3-ultra-550b-a55b:free"),
  TRIAL_DAILY_REQUESTS: positiveInteger.default(45),
  TRIAL_DAILY_TASKS_PER_ACCOUNT: positiveInteger.default(1),
  TRIAL_MAX_CONCURRENT_RESEARCH: positiveInteger.default(1),
  TRIAL_REQUESTS_PER_MINUTE: positiveInteger.default(18),
  MAX_CONCURRENT_RESEARCH: positiveInteger.default(2),
});
export const config = Env.parse(process.env);

export const builtinModels = config.BUILTIN_MODELS.split(",")
  .map((id) => id.trim())
  .filter(Boolean)
  .map((id) => ({
    id,
    displayName: id,
    providerId: "server-default",
    providerName: config.MODEL_PROVIDER_NAME,
    protocol: config.MODEL_PROTOCOL,
    baseUrl: config.MODEL_BASE_URL,
    hasApiKey: Boolean(config.MODEL_API_KEY),
  }));
