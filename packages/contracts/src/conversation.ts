import { z } from "zod";
import { ModelSelection } from "./models.js";

export const MessagePriority = z.enum(["immediate", "queued"]);
export type MessagePriority = z.infer<typeof MessagePriority>;
export const ArtifactSelection = z.object({
  artifactId: z.string().uuid(),
  version: z.number().int().positive(),
  text: z.string().min(1).max(12000),
});
export type ArtifactSelection = z.infer<typeof ArtifactSelection>;
export const ConversationMessageInput = z.object({
  id: z.string().uuid(),
  content: z.string().trim().min(1).max(12000),
  priority: MessagePriority.default("immediate"),
  selection: ArtifactSelection.optional(),
  model: ModelSelection.optional(),
});
export type ConversationMessageInput = z.infer<typeof ConversationMessageInput>;
export const ConversationMessage = z.object({
  id: z.string(),
  taskId: z.string(),
  role: z.enum(["user", "assistant"]),
  content: z.string(),
  // Runtime agent message item id. Older persisted messages do not have it.
  itemId: z.string().nullable().optional(),
  phase: z.enum(["commentary", "delivery", "legacy"]),
  priority: MessagePriority,
  status: z.enum(["received", "queued", "processing", "handled", "withdrawn"]),
  runId: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  artifactIds: z.array(z.string()).default([]),
  selection: ArtifactSelection.optional(),
  model: ModelSelection.optional(),
});
export type ConversationMessage = z.infer<typeof ConversationMessage>;
export const WorkRunKind = z.enum([
  "clarification",
  "planning",
  "research",
  "review",
  "reply",
]);
export type WorkRunKind = z.infer<typeof WorkRunKind>;
export const WorkRunFailure = z.object({
  code: z.string().min(1).max(120),
  phase: z.string().max(300),
  operationId: z.string().nullable().optional(),
  operationLabel: z.string().nullable().optional(),
  lastSuccessfulOperation: z.string().nullable().optional(),
  message: z.string().max(4000),
  retryable: z.boolean(),
  occurredAt: z.string(),
  details: z.record(z.unknown()).optional(),
});
export type WorkRunFailure = z.infer<typeof WorkRunFailure>;
export const WorkRun = z.object({
  id: z.string().uuid(),
  taskId: z.string().uuid(),
  kind: WorkRunKind,
  status: z.enum([
    "running",
    "waiting_user",
    "completed",
    "interrupted",
    "failed",
  ]),
  messageIds: z.array(z.string()),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  updatedAt: z.string(),
  activity: z.string(),
  summary: z.string(),
  failure: WorkRunFailure.nullable().optional(),
});
export type WorkRun = z.infer<typeof WorkRun>;
export const QuestionInput = z.object({
  id: z.string().min(1).max(80),
  header: z.string().trim().min(1).max(12).optional(),
  prompt: z.string().min(1).max(1500),
  options: z
    .array(
      z.object({
        label: z.string().min(1).max(160),
        description: z.string().max(600),
      }),
    )
    .min(2)
    .max(4),
});
export const AskUserInput = z.object({
  title: z.string().min(1).max(180),
  reason: z.string().min(1).max(1500),
  questions: z.array(QuestionInput).min(1).max(3),
});
export type AskUserInput = z.infer<typeof AskUserInput>;
export const UserQuestions = AskUserInput.extend({
  id: z.string().uuid(),
  taskId: z.string().uuid(),
  runId: z.string().nullable(),
  status: z.enum(["pending", "answered", "superseded"]),
  answers: z.record(z.string()),
  createdAt: z.string(),
  answeredAt: z.string().nullable(),
  submissionId: z.string().nullable(),
});
export type UserQuestions = z.infer<typeof UserQuestions>;
export const PlanContent = z.object({
  title: z.string().min(1).max(180),
  objective: z.string().min(1).max(4000),
  scope: z.string().min(1).max(4000),
  steps: z
    .array(
      z.object({
        id: z.string().min(1).max(80),
        title: z.string().min(1).max(200),
        description: z.string().min(1).max(3000),
      }),
    )
    .min(1)
    .max(20),
  deliverables: z.array(z.string().min(1).max(1000)).min(1).max(12),
  constraints: z.array(z.string().min(1).max(1000)).max(20).default([]),
});
export type PlanContent = z.infer<typeof PlanContent>;
export const ResearchPlan = PlanContent.extend({
  id: z.string().uuid(),
  taskId: z.string().uuid(),
  runId: z.string().nullable(),
  version: z.number().int().positive(),
  status: z.enum(["draft", "approved", "superseded"]),
  createdAt: z.string(),
  approvedAt: z.string().nullable(),
  editedBy: z.enum(["agent", "user"]),
});
export type ResearchPlan = z.infer<typeof ResearchPlan>;
export const DeliveryInput = z.object({
  kind: z.enum(["report", "consensus", "hypothesis", "assessment"]),
  title: z.string().min(1).max(180),
  summary: z.string().min(1).max(4000),
  entityId: z.string().uuid().optional(),
});
export type DeliveryInput = z.infer<typeof DeliveryInput>;
export const ResearchDelivery = DeliveryInput.extend({
  id: z.string().uuid(),
  taskId: z.string().uuid(),
  runId: z.string().nullable(),
  version: z.number().int().positive(),
  contentMarkdown: z.string(),
  evidenceIds: z.array(z.string()),
  createdAt: z.string(),
  taskRevision: z.number().int(),
});
export type ResearchDelivery = z.infer<typeof ResearchDelivery>;
export interface ConversationState {
  mode: "legacy" | "interactive";
  stage:
    | "clarification"
    | "awaiting_answers"
    | "planning"
    | "awaiting_plan"
    | "research";
  messages: ConversationMessage[];
  runs: WorkRun[];
  questions: UserQuestions[];
  plans: ResearchPlan[];
  deliveries: ResearchDelivery[];
  activeRunId: string | null;
  pendingQuestionId: string | null;
  latestPlanId: string | null;
}
