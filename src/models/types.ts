import { z } from "zod";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { EncryptedKey } from "./crypto.js";

export const OwnerId = z.uuid().transform(value => value.toLowerCase());
export const ModelSelectionSchema = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("auto") }),
  z.strictObject({ mode: z.literal("explicit"), connectionId: z.uuid() }),
]);
export type ModelSelection = z.infer<typeof ModelSelectionSchema>;

export const CompatSchema = z.strictObject({
  maxTokensField: z.enum(["max_tokens", "max_completion_tokens"]).optional(),
  supportsDeveloperRole: z.boolean().optional(),
  supportsStore: z.boolean().optional(),
  supportsReasoningEffort: z.boolean().optional(),
  supportsUsageInStreaming: z.boolean().optional(),
});
export const ProfileInputSchema = z.strictObject({
  contextWindow: z.number().int().positive().max(100_000_000).optional(),
  maxTokens: z.number().int().positive().max(100_000_000).optional(),
  reasoning: z.boolean().optional(),
  displayName: z.string().trim().min(1).max(180).optional(),
  thinkingLevel: z.enum(["off", "minimal", "low", "medium", "high", "xhigh"]).optional(),
  input: z.array(z.enum(["text", "image"])).min(1).max(2).optional(),
  compat: CompatSchema.optional(),
});
export const ConnectionDraftSchema = z.strictObject({
  source: z.enum(["builtin", "custom"]),
  name: z.string().trim().min(1).max(120),
  providerId: z.string().trim().min(1).max(100).optional(),
  regionId: z.string().trim().min(1).max(80).optional(),
  modelId: z.string().trim().min(1).max(300),
  api: z.enum(["openai-completions", "anthropic-messages"]).optional(),
  baseUrl: z.string().trim().min(1).max(2000).optional(),
  fullUrl: z.boolean().default(false),
  profile: ProfileInputSchema.optional(),
  apiKey: z.string().trim().min(1).max(4096).optional(),
  enabled: z.boolean().default(true),
});
export type ConnectionDraft = z.input<typeof ConnectionDraftSchema>;
export type ParsedDraft = z.output<typeof ConnectionDraftSchema>;
export type SupportedApi = "openai-completions" | "openai-responses" | "anthropic-messages";

export interface ModelProfile {
  displayName?: string;
  thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
  contextWindow: number;
  maxTokens: number;
  reasoning: boolean;
  input: ("text" | "image")[];
  compat?: z.infer<typeof CompatSchema> | Model<Api>["compat"];
  source: "catalog" | "provider" | "manual";
  // null means unknown price, including when Pi needs zero-valued cost placeholders.
  pricing: Model<Api>["cost"] | null;
}

export interface Connection {
  id: string;
  ownerId: string;
  source: "builtin" | "custom";
  name: string;
  providerId: string;
  modelId: string;
  api: SupportedApi;
  baseUrl: string;
  fullUrl: boolean;
  profile: ModelProfile;
  enabled: boolean;
  verifiedAt: string;
  createdAt: string;
  updatedAt: string;
}
export interface StoredConnection extends Connection { encryptedKey: EncryptedKey }
export interface PublicConnection extends Connection { keyConfigured: boolean }
export type ConnectionDefinition = Omit<Connection, "verifiedAt" | "createdAt" | "updatedAt">;

/** Server-only: never serialize this object into an HTTP response or log. */
export interface ResolvedConnection {
  connection: ConnectionDefinition;
  apiKey: string;
  source: "personal" | "trial";
  beforeRequest?: () => Promise<void>;
}
export interface SaveOptions {
  connectionId?: string;
  expectedUpdatedAt?: string;
}
export interface VerificationResult {
  streaming: true;
  toolRoundTrip: true;
}
export interface TrialConfig {
  apiKey: string;
  modelId: string;
  dailyRequests: number;
  requestsPerMinute: number;
}
