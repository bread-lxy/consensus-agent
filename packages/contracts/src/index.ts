export * from "./conversation.js";
export * from "./evolution.js";
export * from "./models.js";

import { z } from "zod";
import { ModelSelection } from "./models.js";

export const TaskStatus = z.enum([
  "queued",
  "running",
  "waiting_user",
  "waiting_provider",
  "interrupted",
  "completed",
  "completed_with_gaps",
  "failed",
  "cancelled",
]);
export type TaskStatus = z.infer<typeof TaskStatus>;

export const ResearchInput = z.object({
  question: z.string().trim().min(5).max(12000),
  title: z.string().trim().max(180).optional(),
  asOf: z.string().datetime().optional(),
  language: z.enum(["zh", "en"]).default("zh"),
  model: ModelSelection.optional(),
});
export type ResearchInput = z.infer<typeof ResearchInput>;
export const ResearchTask = z.object({
  id: z.string().uuid(),
  // Nullable only for rows created before account isolation was introduced.
  // API routes omit those rows unless the caller owns the migrated legacy account.
  ownerId: z.string().uuid().nullable().optional(),
  researchVersion: z.literal(2).optional(),
  parentTaskId: z.string().uuid().optional(),
  interactionMode: z.enum(["interactive", "legacy"]).optional(),
  title: z.string(),
  titleSource: z.enum(["manual", "automatic"]).optional(),
  titleStatus: z.enum(["pending", "ready", "failed"]).optional(),
  originalTitle: z.string().optional(),
  question: z.string(),
  status: TaskStatus,
  phase: z.string(),
  language: z.enum(["zh", "en"]),
  asOf: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  model: z.string().nullable(),
  modelSelection: ModelSelection.optional(),
  modelBinding: z
    .object({
      providerId: z.string(),
      modelId: z.string(),
      displayName: z.string(),
      source: z.enum(["custom", "trial", "server", "codex"]),
      selectedBy: ModelSelection,
      boundAt: z.string().datetime(),
    })
    .optional(),
  providerRetryAt: z.string().datetime().nullable().optional(),
  modelProvider: z.string().nullable().optional(),
  threadId: z.string().nullable(),
  turnId: z.string().nullable(),
  strategyVersion: z.string(),
  agentRevisionId: z.string().uuid().optional(),
  revision: z.number().int().nonnegative(),
  reportMarkdown: z.string(),
  error: z.string().nullable(),
});
export type ResearchTask = z.infer<typeof ResearchTask>;
export const Evidence = z.object({
  id: z.string().uuid(),
  taskId: z.string().uuid(),
  url: z.string().url(),
  title: z.string(),
  publisher: z.string(),
  publishedAt: z.string().nullable(),
  retrievedAt: z.string(),
  sourceGroup: z.string(),
  contentHash: z.string(),
  content: z.string(),
  excerpt: z.string(),
  directed: z.boolean(),
  kind: z.enum(["web", "pdf", "data"]),
  metadata: z.record(z.unknown()).default({}),
});
export type Evidence = z.infer<typeof Evidence>;
export const EvidenceLocation = z.object({
  evidenceId: z.string().uuid(),
  quote: z.string().min(1),
  start: z.number().int().nonnegative().optional(),
  end: z.number().int().nonnegative().optional(),
  page: z.number().int().positive().optional(),
  table: z.string().optional(),
});
export type EvidenceLocation = z.infer<typeof EvidenceLocation>;
export const Claim = z.object({
  propositionId: z.string().uuid().optional(),
  evidenceLocations: z.array(EvidenceLocation).optional(),
  id: z.string().uuid(),
  taskId: z.string().uuid(),
  actor: z.string(),
  statement: z.string(),
  subject: z.string(),
  stance: z.enum(["supports", "opposes", "uncertain"]),
  evidenceIds: z.array(z.string().uuid()).min(1),
  quote: z.string(),
  period: z.string().nullable(),
  metric: z.string().nullable(),
  value: z.number().nullable(),
  unit: z.string().nullable(),
  createdAt: z.string(),
});
export type Claim = z.infer<typeof Claim>;
export const ConsensusSnapshot = z.object({
  samplingPlanId: z.string().uuid().optional(),
  sourceFamilyIds: z.array(z.string()).optional(),
  id: z.string().uuid(),
  taskId: z.string().uuid(),
  asOf: z.string(),
  createdAt: z.string(),
  question: z.string(),
  samplingRules: z.string(),
  evidenceIds: z.array(z.string().uuid()),
  claimIds: z.array(z.string().uuid()),
  summary: z.string(),
  limitations: z.array(z.string()),
  positions: z.array(
    z.object({
      // Legacy snapshots predate proposition-specific positions and remain immutable.
      subject: z.string().min(1).optional(),
      label: z.string(),
      stance: z.enum(["supports", "opposes", "uncertain"]),
      actors: z.array(z.string()),
      claimIds: z.array(z.string()),
    }),
  ),
});
export type ConsensusSnapshot = z.infer<typeof ConsensusSnapshot>;
export const Hypothesis = z.object({
  propositionId: z.string().uuid().optional(),
  counterSearchIds: z.array(z.string().uuid()).optional(),
  competingExplanations: z.array(z.string()).optional(),
  evidenceLocations: z.array(EvidenceLocation).optional(),
  id: z.string().uuid(),
  taskId: z.string().uuid(),
  consensusId: z.string().uuid(),
  title: z.string(),
  statement: z.string(),
  divergence: z.string(),
  mechanism: z.string(),
  evidenceIds: z.array(z.string().uuid()).min(1),
  counterEvidenceIds: z.array(z.string().uuid()),
  counterEvidenceSearch: z.string().default(""),
  falsifier: z.string(),
  resolutionDate: z.string(),
  prediction: z.string(),
  probability: z.number().min(0).max(1).nullable(),
  status: z.enum(["candidate", "supported", "rejected", "pending", "resolved"]),
  outcome: z.string().nullable(),
  resolution: z
    .object({
      verdict: z.enum(["confirmed", "refuted", "inconclusive"]),
      evidenceIds: z.array(z.string().uuid()),
      resolvedAt: z.string(),
      quote: z.string(),
    })
    .optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Hypothesis = z.infer<typeof Hypothesis>;
export const Finding = z.object({
  code: z.string(),
  severity: z.enum(["info", "warning", "error"]),
  message: z.string(),
  evidenceIds: z.array(z.string()).default([]),
});
export const Assessment = z.object({
  id: z.string().uuid(),
  taskId: z.string().uuid(),
  revision: z.number().int(),
  createdAt: z.string(),
  provenance: z
    .object({
      contextHash: z.string(),
      reviewerModel: z.string(),
      reviewerThreadId: z.string(),
      reviewerTurnId: z.string(),
      isolated: z.boolean(),
      mode: z.enum(["standard", "retrospective"]).optional(),
    })
    .optional(),
  rubricVersion: z.string(),
  kind: z.enum(["programmatic", "independent"]),
  passed: z.boolean(),
  dimensions: z.array(
    z.object({
      key: z.string(),
      label: z.string(),
      score: z.number().min(0).max(4),
      reason: z.string(),
    }),
  ),
  findings: z.array(Finding),
  criteria: z.array(z.string()),
  suggestedActions: z.array(z.string()),
});
export type Assessment = z.infer<typeof Assessment>;
export const StrategyVersion = z.object({
  id: z.string(),
  name: z.string(),
  instructions: z.string(),
  status: z.enum(["active", "candidate", "rejected", "retired"]),
  createdAt: z.string(),
  parentId: z.string().nullable(),
  rationale: z.string(),
  evaluation: z.record(z.unknown()).nullable(),
});
export type StrategyVersion = z.infer<typeof StrategyVersion>;
export const ResearchEvent = z.object({
  id: z.string(),
  taskId: z.string(),
  type: z.string(),
  timestamp: z.string(),
  data: z.record(z.unknown()),
});
export type ResearchEvent = z.infer<typeof ResearchEvent>;
export interface ResearchBundle {
  task: ResearchTask;
  evidence: Evidence[];
  claims: Claim[];
  consensus: ConsensusSnapshot[];
  hypotheses: Hypothesis[];
  assessments: Assessment[];
  criteria: TaskCriteria[];
}
export interface RuntimeStatus {
  connected?: boolean;
  modelReady?: boolean;
  ready: boolean;
  authenticated: boolean;
  model: string | null;
  version: string | null;
  message: string;
}
export type EntityKind =
  | "evidence"
  | "claims"
  | "consensus"
  | "hypotheses"
  | "assessments"
  | "criteria"
  | "conversation_messages"
  | "work_runs"
  | "user_questions"
  | "research_plans"
  | "research_deliveries"
  | "sampling_plans"
  | "propositions"
  | "search_records"
  | "native_searches"
  | "source_links"
  | "research_work"
  | "report_outlines"
  | "claim_audits"
  | "investigations"
  | "calculations"
  | "figures";
export interface ResearchRepository {
  getTask(id: string): Promise<ResearchTask | null>;
  updateTask(id: string, patch: Partial<ResearchTask>): Promise<ResearchTask>;
  listEntities<T>(taskId: string, kind: EntityKind): Promise<T[]>;
  saveEntity<T extends { id: string; taskId: string }>(
    kind: EntityKind,
    entity: T,
  ): Promise<T>;
  /** Binary assets stay outside public entity payloads and model context. */
  saveFigureImage(
    taskId: string,
    figureId: string,
    png: Uint8Array,
  ): Promise<void>;
  readFigureImage(taskId: string, figureId: string): Promise<Uint8Array | null>;
  appendEvent(
    taskId: string,
    type: string,
    data: Record<string, unknown>,
  ): Promise<ResearchEvent>;
  getBundle(taskId: string): Promise<ResearchBundle>;
}

export const TaskCriteria = z.object({
  id: z.string().uuid(),
  taskId: z.string().uuid(),
  version: z.string(),
  createdAt: z.string(),
  frozenAt: z.string(),
  criteria: z.array(
    z.object({
      id: z.string(),
      dimension: z.string(),
      description: z.string(),
      verification: z.string(),
      required: z.boolean(),
      evidenceIds: z.array(z.string()).optional(),
    }),
  ),
});
export type TaskCriteria = z.infer<typeof TaskCriteria>;
