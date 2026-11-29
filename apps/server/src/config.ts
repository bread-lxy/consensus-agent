import { resolve } from "node:path";
import { config as dotenv } from "dotenv";
import { z } from "zod";

dotenv({
  path: process.env.CONSENSUS_ENV_FILE ?? "D:/AgentData/consensus-agent/.env",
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
const Env = z.object({
  DATABASE_URL: z.string().min(1),
  DATA_DIR: z.string().default("D:/AgentData/consensus-agent"),
  CODEX_EXECUTABLE: z
    .string()
    .default(
      "D:/AgentData/consensus-agent/runtime/codex-npm/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe",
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
  MODEL: z.string().optional(),
  MAX_CONCURRENT_RESEARCH: z.coerce.number().int().min(1).max(8).default(2),
});
export const config = Env.parse(process.env);
export const projectRoot = resolve(import.meta.dirname, "../../..");
