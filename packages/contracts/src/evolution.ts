import { z } from "zod";
import { ModelSelection } from "./models.js";

const id = z.string().uuid();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const timestamp = z.string().datetime();
export const EvolutionBudget = z
  .object({
    maxGenerations: z.number().int().min(1).max(20),
    candidatesPerGeneration: z.number().int().min(1).max(4),
    maxModelRequests: z.number().int().positive().max(100000),
    maxTokens: z.number().int().positive().max(1000000000),
    maxToolCalls: z.number().int().positive().max(100000),
    maxWallTimeMinutes: z.number().int().min(1).max(10080),
    maxRevisions: z.number().int().min(0).max(3),
  })
  .strict();
export type EvolutionBudget = z.infer<typeof EvolutionBudget>;
export const EvolutionUsage = z
  .object({
    modelRequests: z.number().int().nonnegative(),
    tokens: z.number().int().nonnegative(),
    toolCalls: z.number().int().nonnegative(),
    elapsedMs: z.number().nonnegative(),
  })
  .strict();
export type EvolutionUsage = z.infer<typeof EvolutionUsage>;
export const EvolutionModelBinding = z
  .object({
    selection: ModelSelection,
    providerId: z.string().min(1),
    modelId: z.string().min(1),
    configurationHash: digest,
  })
  .strict();
export type EvolutionModelBinding = z.infer<typeof EvolutionModelBinding>;
export const AgentArtifact = z
  .object({
    path: z
      .string()
      .regex(
        /^(task_agent\.py|meta_agent\.py|skills\/[a-zA-Z0-9_-]+\.md|tools\/[a-zA-Z0-9_-]+\.py|policies\/[a-zA-Z0-9_-]+\.(?:py|md))$/,
      ),
    content: z.string().min(1).max(80000),
  })
  .strict();
export const AgentRevision = z
  .object({
    id,
    ownerId: id,
    parentId: id.nullable(),
    name: z.string().min(1).max(160),
    rationale: z.string().min(1).max(12000),
    instructions: z.string().min(1).max(24000),
    artifacts: z.array(AgentArtifact).min(2).max(24),
    contentHash: digest,
    upstreamCommit: z.string().regex(/^[a-f0-9]{40}$/),
    status: z.enum([
      "baseline",
      "candidate",
      "accepted",
      "rejected",
      "approved",
      "retired",
    ]),
    createdAt: timestamp,
    sourceRunId: id.nullable(),
    generation: z.number().int().nonnegative(),
    approval: z
      .object({
        approvedBy: id,
        approvedAt: timestamp,
        contentHash: digest,
        runId: id,
      })
      .nullable(),
  })
  .strict()
  .superRefine((revision, ctx) => {
    const paths = revision.artifacts.map((artifact) => artifact.path);
    if (new Set(paths).size !== paths.length)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "候选文件路径重复",
        path: ["artifacts"],
      });
    for (const required of ["task_agent.py", "meta_agent.py"])
      if (!paths.includes(required))
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "缺少 " + required,
          path: ["artifacts"],
        });
    if (
      revision.artifacts.reduce((sum, item) => sum + item.content.length, 0) >
      240000
    )
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "候选代码超过大小限制",
        path: ["artifacts"],
      });
  });
export type AgentRevision = z.infer<typeof AgentRevision>;
export const ImprovementExperience = z
  .object({
    id,
    ownerId: id,
    taskId: id.nullable(),
    runId: id.nullable(),
    revisionId: id.nullable(),
    kind: z.enum(["research", "correction", "outcome", "experiment"]),
    problem: z.string().max(12000),
    evidence: z
      .array(
        z.object({
          taskId: id,
          reference: z.string().max(500),
          detail: z.string().max(4000),
        }),
      )
      .max(100),
    hypothesis: z.string().max(12000),
    observed: z.string().max(24000),
    verdict: z.enum(["unverified", "supported", "refuted", "inconclusive"]),
    modelContext: z.string().max(2000),
    fingerprint: digest,
    createdAt: timestamp,
  })
  .strict();
export type ImprovementExperience = z.infer<typeof ImprovementExperience>;
export const EvolutionPair = z
  .object({
    definitionId: z.string(),
    baselineTaskId: id,
    candidateTaskId: id,
  })
  .strict();
export type EvolutionPair = z.infer<typeof EvolutionPair>;
export const EvolutionEvaluation = z
  .object({
    eligible: z.boolean(),
    reasons: z.array(z.string()),
    expectedPairs: z.number().int().nonnegative(),
    validatedPairs: z.number().int().nonnegative(),
    baselineMean: z.number().nullable(),
    candidateMean: z.number().nullable(),
    meanGain: z.number().nullable(),
    dimensionGains: z.record(z.number()),
    taskIds: z.array(id),
    interpretation: z.string(),
  })
  .strict();
export type EvolutionEvaluation = z.infer<typeof EvolutionEvaluation>;
export const EvolutionCandidate = z
  .object({
    id,
    revisionId: id,
    parentRevisionId: id,
    generation: z.number().int().nonnegative(),
    status: z.enum([
      "proposed",
      "evaluating",
      "accepted",
      "rejected",
      "failed",
    ]),
    pairs: z.array(EvolutionPair),
    evaluation: EvolutionEvaluation.nullable(),
    error: z.string().nullable(),
  })
  .strict();
export type EvolutionCandidate = z.infer<typeof EvolutionCandidate>;
export const EvolutionRun = z
  .object({
    id,
    ownerId: id,
    version: z.number().int().nonnegative(),
    objective: z.string().min(5).max(12000),
    mode: z.enum(["recursive", "fixed_meta", "memory_only", "fixed"]),
    status: z.enum([
      "queued",
      "running",
      "paused",
      "waiting_provider",
      "awaiting_review",
      "completed",
      "cancelled",
      "failed",
    ]),
    phase: z.enum([
      "collect",
      "propose",
      "development",
      "confirmation",
      "meta_evaluation",
      "review",
      "finished",
    ]),
    baselineRevisionId: id,
    incumbentRevisionId: id,
    models: z.object({
      research: EvolutionModelBinding,
      improver: EvolutionModelBinding,
      reviewer: EvolutionModelBinding,
    }),
    tasksetVersion: z.string(),
    tasksetHash: digest,
    evaluatorVersion: z.string(),
    budget: EvolutionBudget,
    usage: EvolutionUsage,
    generation: z.number().int().nonnegative(),
    candidates: z.array(EvolutionCandidate),
    confirmation: z
      .object({
        revisionId: id,
        pairs: z.array(EvolutionPair),
        evaluation: EvolutionEvaluation.nullable(),
      })
      .nullable(),
    metaEvaluation: z
      .object({
        baselineMetaRevisionId: id,
        candidateMetaRevisionId: id,
        baselineOffspringRevisionId: id.nullable(),
        candidateOffspringRevisionId: id.nullable(),
        pairs: z.array(EvolutionPair),
        evaluation: EvolutionEvaluation.nullable(),
      })
      .nullable(),
    experienceIds: z.array(id),
    createdAt: timestamp,
    updatedAt: timestamp,
    startedAt: timestamp.nullable(),
    completedAt: timestamp.nullable(),
    error: z.string().nullable(),
    pauseReason: z.string().nullable(),
  })
  .strict();
export type EvolutionRun = z.infer<typeof EvolutionRun>;
export const EvolutionStartInput = z
  .object({
    objective: z.string().trim().min(5).max(12000),
    mode: z
      .enum(["recursive", "fixed_meta", "memory_only", "fixed"])
      .default("recursive"),
    budget: EvolutionBudget,
  })
  .strict();
export type EvolutionStartInput = z.infer<typeof EvolutionStartInput>;
export interface EvolutionOverview {
  available: boolean;
  executionState?: "starting" | "ready" | "unavailable";
  message: string;
  activeRevisionId: string | null;
  revisions: AgentRevision[];
  runs: EvolutionRun[];
  experiences: ImprovementExperience[];
}

export const EvolutionDiagnostics = z.object({
  checkedAt: timestamp,
  durationMs: z.number().int().nonnegative(),
  modelRequests: z.literal(0),
  upstreamCommit: z.string(),
  checks: z.object({
    research: z.literal(true),
    modification: z.literal(true),
    inheritance: z.literal(true),
  }),
});
export type EvolutionDiagnostics = z.infer<typeof EvolutionDiagnostics>;
