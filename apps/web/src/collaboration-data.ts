import { ResultPlanSchema, type SavedResearchResult } from "@consensus/web-client";
export const PlanContent = ResultPlanSchema;
export type PlanContent = NonNullable<SavedResearchResult["plan"]>;
export type ResearchPlan = PlanContent & { id: string; taskId: string; version: number; approvedAt?: string };
export type UserQuestions = NonNullable<SavedResearchResult["questions"]> & { id: string; taskId: string; answers: Record<string,string>; reason?: string; answeredAt?: string };
