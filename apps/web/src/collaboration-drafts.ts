import { z } from "zod";
import { useDraft } from "./drafts";
import type { ResearchPlan } from "./collaboration-data";
export const useDraftKey = () => (sessionId: string, name: string) => `collaboration:${sessionId}:${name}`;
export function useStoredDraft<T>(name: string, initial: T, schema: z.ZodType<T>) {
  const [value, setValue] = useDraft(name, { json: JSON.stringify(initial) });
  let parsed = initial;
  try { const result = schema.safeParse(JSON.parse(value.json)); if (result.success) parsed = result.data; } catch { /* 损坏的浏览器草稿不阻止表单打开。 */ }
  return [parsed, (next: T) => setValue({ json: JSON.stringify(next) })] as const;
}
/** 相同内容重试保留编号；编辑内容后使用新编号，避免把旧请求当成新回答。 */
export function useSubmissionId(name: string) {
  const [value, setValue] = useDraft(name, { requestId: "", fingerprint: "" });
  return (message: string) => {
    if (value.requestId && value.fingerprint === message) return value.requestId;
    const requestId = crypto.randomUUID(); setValue({ requestId, fingerprint: message }); return requestId;
  };
}
export function planContent(plan: ResearchPlan) {
  const { title, objective, scope, steps, deliverables, constraints } = plan;
  return { title, objective, scope, steps, deliverables, constraints };
}
export const PlanDraftSchema = z.object({ version: z.number().int().positive(), content: z.object({
  title: z.string(), objective: z.string(), scope: z.string(),
  steps: z.array(z.object({ id: z.string(), title: z.string(), description: z.string() })),
  deliverables: z.array(z.string()), constraints: z.array(z.string()),
}) });
