import { z } from "zod";
import { researchLimitsSchema } from "./limits.js";

// 这些地址只能由服务端管理员配置，不能由工具参数或用户消息覆盖。
const serviceUrl = z.url().refine(value => {
  const url = new URL(value);
  return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
}, "服务地址必须是没有凭据、查询参数和片段的 HTTP(S) URL");

const configSchema = z.object({
  limits: researchLimitsSchema.partial().optional(),
  search: z.discriminatedUnion("provider", [
    z.object({ provider: z.literal("searxng"), baseUrl: serviceUrl }).strict(),
    z.object({ provider: z.literal("tavily"), apiKey: z.string().trim().min(1) }).strict(),
  ]).optional(),
  sandbox: z.object({
    baseUrl: serviceUrl,
    apiKey: z.string().trim().optional(),
    image: z.string().trim().min(1),
  }).strict().optional(),
}).strict();

export type ResearchConfig = z.infer<typeof configSchema>;

export function parseResearchConfig(value: ResearchConfig = {}): ResearchConfig {
  const result = configSchema.safeParse(value);
  if (!result.success) throw new Error("研究工具配置无效。请检查 search 的 provider/地址/密钥、sandbox 的地址/image 及 limits 容量配置；参见 docs/research-tools.md。");
  return result.data;
}

/** 只在应用组装时读取环境变量；每个会话取得独立配置，不改动进程环境。 */
export function loadResearchConfig(env: NodeJS.ProcessEnv = process.env): ResearchConfig {
  const provider = env.RESEARCH_SEARCH_PROVIDER?.trim();
  if (provider && provider !== "searxng" && provider !== "tavily") {
    throw new Error("RESEARCH_SEARCH_PROVIDER 仅支持 searxng 或 tavily。");
  }
  return parseResearchConfig({
    search: provider === "searxng" ? { provider, baseUrl: env.SEARXNG_BASE_URL ?? "" }
      : provider === "tavily" ? { provider, apiKey: env.TAVILY_API_KEY ?? "" } : undefined,
    sandbox: env.OPENSANDBOX_BASE_URL?.trim() ? {
      baseUrl: env.OPENSANDBOX_BASE_URL.trim(), apiKey: env.OPENSANDBOX_API_KEY,
      image: env.OPENSANDBOX_IMAGE ?? "",
    } : undefined,
  });
}
