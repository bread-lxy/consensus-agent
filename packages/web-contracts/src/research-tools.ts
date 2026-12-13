import { z } from "zod";

export const ResearchProviderSchema = z.enum(["tavily", "exa", "firecrawl"]);
export type ResearchProvider = z.infer<typeof ResearchProviderSchema>;
export const ResearchToolLimitsSchema = z.strictObject({
  modelRequests: z.number().int().min(1).max(2000).nullable(),
  toolCalls: z.number().int().min(1).max(2000).nullable(),
  calculations: z.number().int().min(1).max(2000).nullable(),
  maxDurationMs: z.number().int().min(60000).max(86400000).nullable(),
});
const providerUpdate = z.strictObject({ enabled: z.boolean().optional(), apiKey: z.string().trim().min(1).max(4096).regex(/^[!-~]+$/).nullable().optional() });
export const ResearchToolSettingsInputSchema = z.strictObject({
  mode: z.enum(["platform", "personal"]).optional(),
  defaultSearch: z.enum(["tavily", "exa"]).optional(),
  providers: z.strictObject({ tavily: providerUpdate.optional(), exa: providerUpdate.optional(), firecrawl: providerUpdate.optional() }).optional(),
  secUserAgent: z.string().trim().min(8).max(250).regex(/^[\x20-\x7e]+$/).nullable().optional(),
  limits: ResearchToolLimitsSchema.partial().optional(),
});
export type ResearchToolSettingsInput = z.infer<typeof ResearchToolSettingsInputSchema>;
export interface ResearchToolSettings {
  /** 仅控制搜索服务来源；Firecrawl 使用独立的 enabled 开关。 */
  mode: "platform" | "personal";
  defaultSearch: "tavily" | "exa";
  providers: Record<ResearchProvider, { enabled: boolean; keyConfigured: boolean }>;
  secUserAgent: string | null;
  limits: z.infer<typeof ResearchToolLimitsSchema>;
  platform: { search: "tavily" | "exa" | "searxng" | null; calculations: boolean };
  migrationNotice?: string;
}
