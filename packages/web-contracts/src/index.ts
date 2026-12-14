import { z } from "zod";
import { DiscussionReplySchema, DiscussionStateSchema, type DiscussionState } from "./discussion.js";

export * from "./evaluations.js";
export const protocolVersion = 1 as const;
export interface Account { id: string; username: string | null; legacy: boolean }
export interface AccountSession { authenticated: boolean; user: Account | null; setupRequired: boolean; legacyAvailable: boolean }
export interface ServiceHealth { status: "ok" | "standby" | "unavailable"; ready: boolean; commit: string; protocolVersion: 1; search: boolean; calculations: boolean }
export interface SessionSummary { sessionId: string; title: string; archived: boolean; updatedAt: string; status: string | null; titleStatus?: "pending" | "ready" | "failed"; question?: string; informationCutoff?: string }
export type SessionStatusFilter = "all" | "active" | "finished" | "stopped";
export interface SessionList extends Page<SessionSummary> { total: number; activeCount: number; matchedTotal: number }
export interface Page<T> { items: T[]; nextOffset: number | null }
export interface ModelImport { id: string; name: string; draft: ConnectionDraft | null; issue: string | null; importedAt: string | null }
export interface LegacySummary { id: string; title: string; status: string; createdAt: string }
export interface LegacyEntity { id: string; kind: string; title: string; content: string; url?: string; details?: Record<string, unknown> }
export interface LegacyDetail extends LegacySummary { question: string; reportMarkdown: string; entities: LegacyEntity[]; nextOffset: number | null }
export const SessionMetadataSchema = z.strictObject({ title: z.string().trim().min(1).max(160).optional(), archived: z.boolean().optional() });
export const Id = z.uuid().transform(value => value.toLowerCase());
export const ModelSelectionSchema = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("auto") }),
  z.strictObject({ mode: z.literal("explicit"), connectionId: Id }),
]);
export type ModelSelection = z.infer<typeof ModelSelectionSchema>;
export const ProfileSchema = z.strictObject({
  displayName: z.string().trim().min(1).max(180).optional(),
  contextWindow: z.number().int().positive().max(100_000_000).optional(),
  maxTokens: z.number().int().positive().max(100_000_000).optional(),
  reasoning: z.boolean().optional(), thinkingLevel: z.enum(["off", "minimal", "low", "medium", "high", "xhigh"]).optional(), input: z.array(z.enum(["text", "image"])).min(1).max(2).optional(),
  compat: z.strictObject({ maxTokensField: z.enum(["max_tokens", "max_completion_tokens"]).optional(),
    supportsDeveloperRole: z.boolean().optional(), supportsStore: z.boolean().optional(),
    supportsReasoningEffort: z.boolean().optional(), supportsUsageInStreaming: z.boolean().optional() }).optional(),
});
export const ConnectionDraftSchema = z.strictObject({
  source: z.enum(["builtin", "custom"]), name: z.string().trim().min(1).max(120),
  providerId: z.string().trim().min(1).max(100).optional(), regionId: z.string().trim().min(1).max(80).optional(),
  modelId: z.string().trim().min(1).max(300), api: z.enum(["openai-completions", "anthropic-messages"]).optional(),
  baseUrl: z.string().trim().min(1).max(2000).optional(), fullUrl: z.boolean().optional(),
  profile: ProfileSchema.optional(), apiKey: z.string().trim().min(1).max(4096).optional(), enabled: z.boolean().optional(),
});
export type ConnectionDraft = z.infer<typeof ConnectionDraftSchema>;
export const DiscoverySchema = ConnectionDraftSchema.pick({ source: true, providerId: true, regionId: true, api: true, baseUrl: true, fullUrl: true, apiKey: true });
export const ResearchContextSchema = z.strictObject({
  purpose: z.string().max(12000).optional(), scope: z.string().max(12000).optional(),
  informationCutoff: z.string().max(200).optional(), outputPreference: z.string().max(4000).optional(),
});
export const CreateSessionSchema = z.strictObject({ selection: ModelSelectionSchema, context: ResearchContextSchema.optional() });
export type CreateSessionInput = z.infer<typeof CreateSessionSchema>;
export const StartResearchSchema = CreateSessionSchema.extend({
  requestId: Id, question: z.string().trim().min(1).max(120000), title: z.string().trim().min(1).max(160).optional(),
  parentSessionId: Id.optional(), mode: z.enum(["interactive", "autonomous"]).optional(), searchLimit: z.number().int().min(1).max(1000).optional(),
}).refine(input => input.searchLimit === undefined || input.mode === "interactive", { path: ["searchLimit"], message: "仅互动研究支持累计搜索限制。" });
export type StartResearchInput = z.infer<typeof StartResearchSchema>;
export interface StartedResearch { sessionId: string; requestId: string }
export const ChatSchema = z.strictObject({ sessionId: Id, requestId: Id, message: z.string().trim().min(1).max(120000), discussion: DiscussionReplySchema.optional() });
export type ChatInput = z.infer<typeof ChatSchema>;
export const ResumeSchema = z.strictObject({ requestId: Id, runId: z.string().min(1) });
export const CancelSchema = z.strictObject({ requestId: Id, runId: z.string().min(1).optional() });
export const DecisionSchema = z.strictObject({ approved: z.boolean(), grantedLimit: z.number().int().positive().optional() });
export const PreferencesSchema = z.strictObject({ language: z.string().max(500).optional(), detail: z.string().max(500).optional(), format: z.string().max(500).optional() });
export type Preferences = z.infer<typeof PreferencesSchema>;
export const LimitsSchema = z.object({ modelRequests: z.number().optional(), toolCalls: z.number().optional(), calculations: z.number().optional(), maxDurationMs: z.number().optional() });
export const RunSchema = z.object({ id: z.string(), prompt: z.string(), startedAt: z.string(),
  status: z.enum(["running", "completed", "failed", "cancelled", "interrupted"]),
  used: z.object({ modelRequests: z.number(), toolCalls: z.number(), calculations: z.number() }),
  limits: LimitsSchema, hardLimits: LimitsSchema, reason: z.string().optional(),
});
export type RunView = z.infer<typeof RunSchema>;
/** Web 请求状态与研究运行预算分开；手动压缩不修改旧 run 的终态。 */
export const OperationSchema = z.object({ requestId: Id, kind: z.enum(["chat", "resume", "compact"]),
  status: z.enum(["active", "completed", "failed", "cancelled", "interrupted"]) });
export type OperationView = z.infer<typeof OperationSchema>;
export const ActivitySchema = z.object({
  retry: z.object({ attempt: z.number(), maxAttempts: z.number().optional(), delayMs: z.number().optional() }).optional(),
  compaction: z.object({ reason: z.string() }).optional(),
});
export type ActivityView = z.infer<typeof ActivitySchema>;
export const ApprovalSchema = z.object({ id: Id, runId: z.string(), kind: z.enum(["tool", "budget", "recovery"]), subject: z.string(),
  status: z.enum(["pending", "approved", "rejected", "expired", "cancelled"]), createdAt: z.string(), expiresAt: z.string(),
  counter: z.enum(["modelRequests", "toolCalls", "calculations"]).optional(), requestedLimit: z.number().optional(), maximum: z.number().optional(), grantedLimit: z.number().optional(),
});
export type ApprovalView = z.infer<typeof ApprovalSchema>;
export const ApiErrorSchema = z.object({ code: z.string(), message: z.string(), requestId: z.string() });
export type ApiErrorBody = z.infer<typeof ApiErrorSchema>;
export const BlockSchema = z.object({ index: z.number().int().nonnegative(), channel: z.enum(["text", "thinking"]), text: z.string() });
export const MessageSchema = z.object({ id: z.string(), role: z.enum(["user", "assistant"]), blocks: z.array(BlockSchema), finished: z.boolean(), error: z.string().optional(), timestamp: z.number().optional(), hasTools: z.boolean().optional() });
export type MessageView = z.infer<typeof MessageSchema>;
export const CalculationSchema = z.object({ material_id: z.string(), execution: z.string(), files_status: z.string(),
  output_files: z.array(z.object({ name: z.string(), status: z.string(), material_id: z.string().optional(), reason: z.string().optional() })),
  cleanup: z.string(), cleanup_error: z.string().optional(), error: z.string().optional(), finished: z.boolean() });
/** 只公开研究工具的显示字段；不透传任意参数、服务配置或密钥。 */
export const ToolInputSchema = z.object({ query: z.string().max(1000).optional(), url: z.string().max(4096).optional(), title: z.string().max(300).optional(),
  materialIds: z.array(z.string()).max(30).optional(), page: z.number().int().positive().optional(), startLine: z.number().int().positive().optional(), limit: z.number().int().positive().optional(),
  provider: z.string().max(80).optional(), timeRange: z.string().max(40).optional() });
export const ToolSummarySchema = z.object({ materialId: z.string().optional(), title: z.string().max(300).optional(), url: z.string().max(4096).optional(),
  count: z.number().int().nonnegative().optional(), cached: z.boolean().optional(), excerpt: z.string().max(2000).optional(),
  items: z.array(z.object({ title: z.string().max(300).optional(), url: z.string().max(4096).optional(), materialId: z.string().optional(),
    line: z.number().int().positive().optional(), page: z.number().int().positive().optional(), snippet: z.string().max(1500).optional(), publishedAt: z.string().max(160).optional() })).max(20).optional(),
  warnings: z.array(z.string().max(1000)).max(8).optional() });
export const ToolPreviewSchema = z.object({ title: z.string().max(300), content: z.string().max(20000) });
export const ToolPreviewDeltaSchema = z.object({ delta: z.string().max(4000), title: z.string().max(300).optional(), reset: z.boolean().optional() });
export type ToolInput = z.infer<typeof ToolInputSchema>;
export type ToolSummary = z.infer<typeof ToolSummarySchema>;
export type ToolPreview = z.infer<typeof ToolPreviewSchema>;
export const ToolSchema = z.object({ id: z.string(), name: z.string(), status: z.enum(["running", "completed", "failed", "unknown"]),
  afterMessageId: z.string().optional(), input: ToolInputSchema.optional(), summary: ToolSummarySchema.optional(),
  preview: ToolPreviewSchema.nullable().optional(), previewDelta: ToolPreviewDeltaSchema.optional(),
  progress: z.object({ phase: z.string(), message: z.string() }).optional(), result: z.string().optional(), truncated: z.boolean().optional(),
  durationMs: z.number().optional(), calculation: CalculationSchema.optional() });
export type ToolView = z.infer<typeof ToolSchema>;
const event = <T extends string, S extends z.ZodType>(type: T, data: S) => z.object({ type: z.literal(type), data });
export const EventBodySchema = z.discriminatedUnion("type", [
  event("snapshot", z.object({ phase: z.enum(["begin", "end"]), run: RunSchema.nullable().optional(), operation: OperationSchema.nullable().optional(), activity: ActivitySchema.optional(), discussion: DiscussionStateSchema.optional(), notices: z.record(z.string(), z.string()).optional(), approvals: z.array(ApprovalSchema).optional() })),
  event("message.start", z.object({ messageId: z.string(), role: z.enum(["user", "assistant"]) })),
  event("message.delta", z.object({ messageId: z.string(), contentIndex: z.number().int().nonnegative(), channel: z.enum(["text", "thinking"]), delta: z.string() })),
  event("message.end", z.object({ messageId: z.string(), error: z.string().optional(), hasTools: z.boolean().optional() })),
  event("tool.start", ToolSchema), event("tool.progress", ToolSchema), event("tool.end", ToolSchema),
  event("approval", ApprovalSchema), event("run", RunSchema),
  event("notice", z.object({ name: z.string(), message: z.string().optional() })),
  event("alert", z.object({ code: z.string(), connectionId: z.string().optional() })),
  event("retry", z.object({ phase: z.enum(["start", "end"]), attempt: z.number(), maxAttempts: z.number().optional(), delayMs: z.number().optional(), success: z.boolean().optional() })),
  event("compaction", z.object({ phase: z.enum(["start", "end"]), reason: z.string(), aborted: z.boolean().optional(), willRetry: z.boolean().optional(), errorMessage: z.string().max(4000).optional(), hasResult: z.boolean().optional() })),
  event("usage", z.object({ input: z.number(), output: z.number(), cacheRead: z.number(), cacheWrite: z.number(), totalTokens: z.number(), cost: z.number().nullable() })),
  event("error", ApiErrorSchema),
  event("done", z.object({ status: z.enum(["completed", "failed", "cancelled", "interrupted"]), run: RunSchema.nullable(), error: ApiErrorSchema.optional(), nextRequestId: Id.optional(), discussion: DiscussionStateSchema.optional() })),
]);
export type EventBody = z.infer<typeof EventBodySchema>;
export const WebEventSchema = z.object({ version: z.literal(protocolVersion), sessionId: Id, requestId: Id.nullable(), runId: z.string().nullable(), streamId: Id,
  sequence: z.number().int().nonnegative(), snapshot: z.boolean(), body: EventBodySchema });
export type WebEvent = z.infer<typeof WebEventSchema>;
export interface PublicConnection {
  id: string; ownerId: string; source: "builtin" | "custom"; name: string; providerId: string; modelId: string;
  api: "openai-completions" | "openai-responses" | "anthropic-messages"; baseUrl: string; fullUrl: boolean;
  profile: { displayName?: string; thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh"; contextWindow: number; maxTokens: number; reasoning: boolean; input: ("text" | "image")[]; source: string; pricing: Record<string, number> | null; compat?: object };
  enabled: boolean; verifiedAt: string; createdAt: string; updatedAt: string; keyConfigured: boolean;
}
export interface SessionView { sessionId: string; run: RunView | null; operation?: OperationView | null; activity?: ActivityView; discussion?: DiscussionState; notices: Record<string, string>; approvals: ApprovalView[] }
export const InputSchema = z.strictObject({ requestId: Id, message: z.string().trim().min(1).max(120000), priority: z.enum(["steer", "followUp"]) });
export type ResearchInput = z.infer<typeof InputSchema>;
export interface QueuedInput extends ResearchInput { runId?: string; operationRequestId?: string; createdAt: string; originalPriority?: ResearchInput["priority"]; status: "queued" | "delivered" | "cancelled" | "interrupted" }
export interface ResearchDetails {
  context: z.infer<typeof ResearchContextSchema>; model: { source: "personal" | "trial"; modelId: string; providerId: string };
  parentSessionId?: string;
}
export interface ResearchResults extends ResearchDetails {
  sessionId: string; messages: MessageView[]; tools: ToolView[]; run: RunView | null; materials: MaterialDescription[];
  documents: ResearchDocument[]; sections: ResearchSection[];
}
export interface ResearchDocument { id: string; kind: "answer" | "note"; title: string; markdown: string; createdAt?: string; messageId?: string; materialId?: string;
  role?: "report" | "note" | "response" | "record"; version?: number; result?: import("./research-results.js").SavedResearchResult }
export interface ResearchSection { id: string; documentId: string; title: string; category: "consensus" | "hypotheses" | "revisions"; markdown: string; line: number }
export * from "./research-results.js";
export * from "./research-notebook.js";
export * from "./research-tools.js";
export interface ModelPreset { id: string; name: string; api: PublicConnection["api"]; regions: { id: string; name: string; providerId: string; baseUrl: string; models: { id: string; name: string; profile: PublicConnection["profile"] }[] }[] }
export type JsonValue = z.infer<ReturnType<typeof z.json>>;
export type DiscoveryInput = z.infer<typeof DiscoverySchema>;
export interface DiscoveryResult { models: { id: string; name: string; profile: { contextWindow?: number; maxTokens?: number; source: "provider" } }[]; message?: string }
export interface VerificationResult { streaming: true; toolRoundTrip: true }
export interface MaterialDescription {
  material_id: string; kind: "source" | "search" | "note" | "calculation" | "artifact"; title: string;
  url?: string; retrieved_at?: string; published_at?: string; author?: string; extraction?: string; media_type?: string;
  publisher?: string; source_group?: string; purpose?: "sampling" | "directed" | "counter_evidence";
  created_at: string; sha256: string; total_lines: number; total_pages?: number; references?: string[]; warnings?: string[];
  file?: { id: string; name: string; mediaType: string; size: number; sha256: string }; indexed_text: "full" | "preview";
  figure?: import("./research-results.js").ResultFigure & { noteId: string };
}
export interface MaterialSearch { matches: (MaterialDescription & { line: number; page?: number; excerpt: string })[]; total: number; next_offset: number | null; search_scope: string }
export interface MaterialRead extends MaterialDescription { lines: { line: number; text: string; page?: number }[]; next_line: number | null; citation: string; read_scope?: "full_file"; result?: import("./research-results.js").SavedResearchResult }

export interface AutoModelStatus { source: "personal" | "trial" | "none"; available: boolean; modelId?: string; displayName?: string; message: string; remainingRequests?: number; remainingMinuteRequests?: number; resetAt?: string; minuteResetAt?: string | null }

export * from "./discussion.js";
