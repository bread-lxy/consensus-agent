import { z } from "zod";

export const taskIdSchema = z.string().uuid();
export const timestampSchema = z.string().datetime({ offset: true });
export const resolutionDateSchema = z.union([
  timestampSchema,
  z.string().date(),
]);
export const dimensionKeys = [
  "source_integrity",
  "consensus_quality",
  "hypothesis_quality",
  "falsifiability",
  "temporal_validity",
  "report_grounding",
] as const;
export const dimensionKeySchema = z.enum(dimensionKeys);
export const DIMENSIONS: Record<(typeof dimensionKeys)[number], string> = {
  source_integrity: "证据可追溯性",
  consensus_quality: "共识样本完整性",
  hypothesis_quality: "假设证据结构",
  falsifiability: "可证伪条件",
  temporal_validity: "时间与指标口径",
  report_grounding: "报告引用结构",
};
const shortText = z.string().trim().min(2).max(500);
const text = z.string().trim().min(8).max(16000);
const ids = z.array(z.string().uuid()).max(300);
export const evidenceLocationSchema = z
  .object({
    evidenceId: z.string().uuid(),
    quote: z.string().trim().min(8).max(16000),
    start: z.number().int().nonnegative().optional(),
    end: z.number().int().positive().optional(),
    page: z.number().int().positive().optional(),
    table: z.string().max(200).optional(),
  })
  .strict();

export const claimAuditInputSchema = z
  .object({
    outlineClaimId: z.string().uuid().optional(),
    statement: text,
    verdict: z.enum(["supported", "insufficient", "contradicted", "uncertain"]),
    reason: text,
    evidenceLocations: z.array(evidenceLocationSchema).max(30),
  })
  .strict();

export const claimInputSchema = z
  .object({
    propositionId: z.string().uuid().optional(),
    evidenceLocations: z.array(evidenceLocationSchema).max(30).optional(),
    actor: shortText,
    statement: text,
    subject: shortText,
    stance: z.enum(["supports", "opposes", "uncertain"]),
    evidenceIds: ids.min(1).max(20),
    quote: z.string().trim().min(8).max(16000),
    period: shortText.nullable().optional(),
    metric: shortText.nullable().optional(),
    value: z.number().finite().nullable().optional(),
    unit: z.string().trim().min(1).max(100).nullable().optional(),
  })
  .strict();
export const consensusInputSchema = z
  .object({
    question: text.optional(),
    samplingRules: z.string().trim().min(20).max(16000),
    claimIds: ids.min(1),
    summary: text,
    limitations: z.array(z.string().trim().min(4).max(2000)).min(1).max(30),
    actorAliases: z
      .array(
        z
          .object({
            canonicalActor: shortText,
            aliases: z.array(shortText).min(1).max(30),
            evidenceIds: ids.min(1),
          })
          .strict(),
      )
      .max(100)
      .default([]),
  })
  .strict();
export const hypothesisInputSchema = z
  .object({
    propositionId: z.string().uuid().optional(),
    counterSearchIds: ids.optional(),
    competingExplanations: z.array(text).max(20).optional(),
    evidenceLocations: z.array(evidenceLocationSchema).max(40).optional(),
    consensusId: z.string().uuid(),
    title: shortText,
    statement: text,
    divergence: text,
    mechanism: text,
    evidenceIds: ids.min(1),
    counterEvidenceIds: ids.default([]),
    counterEvidenceSearch: z.string().trim().min(12).max(16000),
    falsifier: text,
    resolutionDate: resolutionDateSchema,
    prediction: text,
    probability: z.number().finite().min(0).max(1).nullable().optional(),
  })
  .strict();
export const reportInputSchema = z
  .object({ markdown: z.string().trim().min(40).max(250000) })
  .strict();
export const taskCriteriaInputSchema = z
  .object({
    criteria: z
      .array(
        z
          .object({
            id: z.string().regex(/^[a-z][a-z0-9_-]{2,79}$/),
            dimension: dimensionKeySchema,
            description: text,
            verification: text,
            required: z.boolean(),
            evidenceIds: ids.optional(),
          })
          .strict(),
      )
      .min(1)
      .max(20),
  })
  .strict();
export const independentReviewOutputSchema = z
  .object({
    dimensions: z
      .array(
        z
          .object({
            key: dimensionKeySchema,
            score: z.number().int().min(0).max(4),
            reason: z.string().trim().min(12).max(4000),
          })
          .strict(),
      )
      .length(6),
    findings: z
      .array(
        z
          .object({
            code: z.string().regex(/^[A-Z][A-Z0-9_]{2,79}$/),
            severity: z.enum(["info", "warning", "error"]),
            message: z.string().trim().min(8).max(4000),
            evidenceIds: ids,
          })
          .strict(),
      )
      .max(100),
    criteria: z
      .array(
        z
          .object({
            id: z.string(),
            result: z.enum(["met", "not_met", "uncertain"]),
            reason: z.string().trim().min(12).max(4000),
            evidenceIds: ids,
          })
          .strict(),
      )
      .max(20),
    suggestedActions: z.array(z.string().trim().min(4).max(2000)).max(30),
    claimAudits: z.array(claimAuditInputSchema).max(600).optional(),
  })
  .strict();
export const independentReviewerSchema = z
  .object({
    threadId: z.string().trim().min(1).max(300),
    turnId: z.string().trim().min(1).max(300),
    model: z.string().trim().min(1).max(300),
    isolated: z.literal(true),
  })
  .strict();
export type ClaimInput = z.input<typeof claimInputSchema>;
export type ConsensusInput = z.input<typeof consensusInputSchema>;
export type HypothesisInput = z.input<typeof hypothesisInputSchema>;
export type IndependentReviewOutput = z.infer<
  typeof independentReviewOutputSchema
>;
export type IndependentReviewer = z.infer<typeof independentReviewerSchema>;
export const hypothesisResolutionInputSchema = z
  .object({
    hypothesisId: z.string().uuid(),
    resolution: z.enum(["confirmed", "refuted", "inconclusive"]),
    outcome: z.string().trim().min(8).max(16000),
    evidenceIds: z.array(z.string().uuid()).min(1).max(20),
    quote: z.string().trim().min(8).max(16000),
  })
  .strict();
