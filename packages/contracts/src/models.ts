import { z } from "zod";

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
});
export type ModelOption = z.infer<typeof ModelOption>;

export const ModelProviderProtocol = z.enum([
  "openai_compatible",
  "anthropic_messages",
]);
export type ModelProviderProtocol = z.infer<typeof ModelProviderProtocol>;

export const ModelProviderInput = z.object({
  protocol: ModelProviderProtocol,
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
