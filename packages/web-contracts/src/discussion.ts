import { z } from "zod";
import { ResultPlanSchema } from "./research-results.js";

const version = z.number().int().nonnegative();
const optionId = z.string().trim().min(1).max(100);
export const DiscussionOptionSchema = z.strictObject({
  id: optionId, label: z.string().trim().min(1).max(300),
  description: z.string().trim().min(1).max(1500),
  recommended: z.boolean(), evidenceIds: z.array(z.string().regex(/^m[1-9]\d*$/)).max(20),
});
export const DiscussionProposalSchema = z.strictObject({
  kind: z.enum(["scope", "focus"]), summary: z.string().trim().min(1).max(4000),
  options: z.array(DiscussionOptionSchema).min(1).max(6), plan: ResultPlanSchema.optional(),
});
export const PendingDiscussionSchema = DiscussionProposalSchema.extend({ id: z.uuid(), version });
export const DiscussionReplySchema = z.strictObject({
  id: z.uuid(), version, action: z.enum(["confirm", "revise", "finish"]),
  selected: z.array(optionId).max(6), comment: z.string().trim().max(12000).optional(),
  plan: ResultPlanSchema.optional(),
});
export const DiscussionStateSchema = z.object({
  version, phase: z.enum(["survey", "evidence", "verify", "complete"]),
  pending: PendingDiscussionSchema.optional(),
  scope: z.string().optional(), focus: z.string().optional(), finish: z.boolean().optional(),
  searches: version.optional(), reads: version.optional(), searchLimit: version.optional(),
  elapsedMs: version.optional(),
});
export type DiscussionProposal = z.infer<typeof DiscussionProposalSchema>;
export type PendingDiscussion = z.infer<typeof PendingDiscussionSchema>;
export type DiscussionState = z.infer<typeof DiscussionStateSchema>;
export type DiscussionReply = z.infer<typeof DiscussionReplySchema>;
