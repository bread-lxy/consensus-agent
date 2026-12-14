import { z } from "zod";

export const StartEvaluationSchema = z.strictObject({
  suite: z.enum(["quick", "development", "full"]),
  live: z.boolean(),
  models: z.array(z.uuid()).max(2),
  judge: z.uuid().optional(),
  baseline: z.string().regex(/^[0-9a-f-]{36}\.[01]$/).optional(),
}).refine(v => (!v.live || v.suite === "full") && (v.models.length
  ? !!v.judge && new Set(v.models).size === v.models.length && (v.models.length === 1 || !v.baseline)
  : !v.judge && v.suite === "quick"));
export type StartEvaluation = z.infer<typeof StartEvaluationSchema>;
export type EvaluationSuite = StartEvaluation["suite"];
export type EvaluationAction = "pause" | "resume" | "cancel";
export type EvaluationModel = { name: string; modelId: string; provider: string; fingerprint: string; connectionId?: string };
export interface EvaluationSpec {
  suite: EvaluationSuite;
  live: boolean;
  baseline?: string;
  trial: boolean;
  models: EvaluationModel[];
  judge: EvaluationModel;
  commit: string;
  agent: string;
  dataset: string;
  rubric: string;
  search?: string;
  budget: number;
  steps: number;
}
export interface EvaluationRun extends EvaluationSpec {
  id: string;
  created: string;
  updated: string;
  state: "queued" | "running" | "paused" | "completed" | "cancelled";
  completed: number;
  inFlight: boolean;
  current: string;
  reason: string;
  requests: number;
  usage: { role: string; requests: number; input: number; output: number; cached: number; failures: number }[];
}
export interface EvaluationHome {
  runs: EvaluationRun[];
  trial: { available: boolean; message: string; modelId?: string };
  full: boolean;
  search?: string;
  commit: string;
  budgets: Record<EvaluationSuite | "live", number>;
}
export const EvaluationGradeSchema = z.strictObject({
  items: z.record(z.string(), z.strictObject({ pass: z.boolean(), reason: z.string().trim().min(2).max(500) })),
  errors: z.array(z.strictObject({ kind: z.enum(["fabrication", "future", "doubleCount", "contradiction"]), reason: z.string().trim().min(2).max(500) })),
  claims: z.strictObject({ total: z.int().nonnegative(), supported: z.int().nonnegative() }),
  assertsConsensus: z.boolean(), assertsAlternative: z.boolean(), review: z.string().max(500),
});
export type EvaluationGrade = z.infer<typeof EvaluationGradeSchema>;
export const EvaluationReviewSchema = z.strictObject({
  reason: z.string().trim().min(2).max(500), grade: EvaluationGradeSchema, revision: z.int().nonnegative(),
});
export type EvaluationReview = z.infer<typeof EvaluationReviewSchema>;
export interface EvaluationItem {
  question: string;
  cutoff: string;
  delivered: boolean;
  grade: EvaluationGrade;
  review?: EvaluationReview;
  turns: { phase: string; prompt?: string; summary?: string; options: string[]; messages: string[]; report?: string; valid: boolean }[];
  evidence: { id: string; title: string; url?: string; date?: string; text: string; truncated: boolean }[];
  tools: { name: string; status: string }[];
}
export interface EvaluationScore {
  n: number; a: number; b: number; delta: number; interval95: number[];
  wins: number; ties: number; losses: number;
}
export interface EvaluationCounts {
  items: Record<string, { passed: number; total: number }>;
  supported: number; claims: number; unsupportedConsensus: number; missedConsensus: number;
  references: number; falsePositives: number; negatives: number; missed: number; positive: number;
}
export interface EvaluationMarks {
  A?: number; B?: number; C?: number; change?: boolean; stable?: boolean;
  errors: string[]; review: string; failed: string[];
}
export interface EvaluationResult {
  A: EvaluationScore; B: EvaluationScore;
  a: EvaluationCounts; b: EvaluationCounts;
  details: { id: string; question: string; kind: string; variant?: string; a: EvaluationMarks; b: EvaluationMarks; reviewed: boolean }[];
  changes: "single" | "repeat" | "model" | "agent" | "both";
  reviews: number;
}
