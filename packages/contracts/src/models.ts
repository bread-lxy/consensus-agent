import { z } from "zod";

/** An adapter describes provider-specific parameter semantics, not a model family. */
export const ModelAdapter = z.enum([
  "generic",
  "openai",
  "anthropic",
  "moonshot",
  "alibaba",
  "deepseek",
  "openrouter",
]);
export type ModelAdapter = z.infer<typeof ModelAdapter>;

export const ModelFeatureSupport = z.enum([
  "unknown",
  "supported",
  "unsupported",
]);
export const ModelProfile = z.object({
  contextWindow: z
    .number()
    .int()
    .positive()
    .max(100_000_000)
    .nullable()
    .optional(),
  maxOutputTokens: z
    .number()
    .int()
    .positive()
    .max(100_000_000)
    .nullable()
    .optional(),
  tokenParameter: z
    .enum(["auto", "max_tokens", "max_completion_tokens"])
    .optional(),
  reasoningEffort: z.string().trim().min(1).max(40).optional(),
  thinking: z.enum(["auto", "enabled", "disabled"]).optional(),
  features: z
    .object({
      streaming: ModelFeatureSupport.optional(),
      toolCalling: ModelFeatureSupport.optional(),
      structuredOutput: ModelFeatureSupport.optional(),
      vision: ModelFeatureSupport.optional(),
      reasoning: ModelFeatureSupport.optional(),
    })
    .optional(),
  source: z.enum(["manual", "provider", "catalog", "probe"]).optional(),
  sourceUrl: z.string().url().max(2000).optional(),
  observedAt: z.string().datetime().optional(),
  notes: z.array(z.string().max(500)).max(12).optional(),
});
export type ModelProfile = z.infer<typeof ModelProfile>;

export const ModelVerification = z.object({
  status: z.enum(["passed", "failed"]),
  checkedAt: z.string().datetime(),
  error: z.string().nullable().optional(),
  checks: z.object({ streaming: z.boolean(), toolRoundTrip: z.boolean() }),
});
export type ModelVerification = z.infer<typeof ModelVerification>;

export const ModelCapabilities = z.object({
  streaming: z.boolean(),
  toolCalling: z.boolean(),
  longContext: z.boolean(),
  vision: z.boolean(),
  reasoning: z.boolean(),
});
export type ModelCapabilities = z.infer<typeof ModelCapabilities>;

export const ModelSelection = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("auto") }),
  z.object({
    mode: z.literal("explicit"),
    providerId: z.string().min(1).max(160),
    modelId: z.string().min(1).max(300),
    source: z.enum(["builtin", "custom"]),
  }),
]);
export type ModelSelection = z.infer<typeof ModelSelection>;

export const ModelOption = z.object({
  providerId: z.string().min(1),
  providerName: z.string().min(1),
  modelId: z.string().min(1),
  displayName: z.string().min(1),
  source: z.enum(["builtin", "custom"]),
  status: z.enum([
    "available",
    "disabled",
    "auth_required",
    "verification_failed",
  ]),
  capabilities: ModelCapabilities,
  verifiedAt: z.string().datetime().nullable(),
  selectable: z.boolean(),
  adapter: ModelAdapter.optional(),
  profile: ModelProfile.optional(),
});
export type ModelOption = z.infer<typeof ModelOption>;

export const ModelProviderProtocol = z.enum([
  "openai_compatible",
  "anthropic_messages",
]);
export type ModelProviderProtocol = z.infer<typeof ModelProviderProtocol>;

export const ModelProviderInput = z.object({
  protocol: ModelProviderProtocol,
  adapter: ModelAdapter.optional(),
  profile: ModelProfile.optional(),
  name: z.string().trim().min(1).max(120),
  baseUrl: z.string().url().max(2000),
  fullUrl: z.boolean().default(false),
  modelId: z.string().trim().min(1).max(300),
  displayName: z.string().trim().max(160).optional(),
  apiKey: z.string().min(1).max(4096),
  enabled: z.boolean().default(true),
});
export type ModelProviderInput = z.infer<typeof ModelProviderInput>;

export const ModelProviderPublic = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  protocol: ModelProviderProtocol,
  adapter: ModelAdapter.optional(),
  profile: ModelProfile.optional(),
  verification: ModelVerification.optional(),
  baseUrl: z.string().url(),
  fullUrl: z.boolean(),
  modelId: z.string().min(1),
  displayName: z.string().min(1),
  enabled: z.boolean(),
  keyConfigured: z.boolean(),
  status: z.enum(["available", "disabled", "verification_failed"]),
  capabilities: ModelCapabilities,
  verifiedAt: z.string().datetime().nullable(),
  lastError: z.string().nullable(),
});
export type ModelProviderPublic = z.infer<typeof ModelProviderPublic>;

export const ModelDiscoveryInput = ModelProviderInput.pick({
  protocol: true,
  adapter: true,
  baseUrl: true,
  fullUrl: true,
  apiKey: true,
});
export type ModelDiscoveryInput = z.infer<typeof ModelDiscoveryInput>;
export const ModelDiscoveryResult = z.object({
  models: z.array(
    z.object({
      id: z.string().min(1).max(300),
      name: z.string().max(160).optional(),
      profile: ModelProfile,
    }),
  ),
  message: z.string().optional(),
  error: z.string().optional(),
});
export type ModelDiscoveryResult = z.infer<typeof ModelDiscoveryResult>;
