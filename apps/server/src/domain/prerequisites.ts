import { type ResearchBundle, TaskCriteria } from "@consensus/contracts";
import { DomainError } from "./errors.js";
import { taskCriteriaInputSchema } from "./schemas.js";

export function hasPriorResearchResults(bundle: ResearchBundle): boolean {
  return Boolean(
    bundle.claims.length ||
      bundle.consensus.length ||
      bundle.hypotheses.length ||
      bundle.task.reportMarkdown.trim(),
  );
}

export function assertFrozenCriteria(bundle: ResearchBundle): void {
  if (bundle.criteria.length) {
    const parsed = TaskCriteria.safeParse(bundle.criteria[0]);
    if (
      bundle.criteria.length !== 1 ||
      !parsed.success ||
      parsed.data.taskId !== bundle.task.id ||
      !parsed.data.version.trim() ||
      !Number.isFinite(Date.parse(parsed.data.createdAt)) ||
      !Number.isFinite(Date.parse(parsed.data.frozenAt)) ||
      !taskCriteriaInputSchema.safeParse({ criteria: parsed.data.criteria })
        .success ||
      !parsed.data.criteria.some((criterion) => criterion.required) ||
      new Set(parsed.data.criteria.map((criterion) => criterion.id)).size !==
        parsed.data.criteria.length
    )
      throw new DomainError(
        "INVALID_TASK_CRITERIA",
        "任务核查标准必须有且仅有一份有效冻结记录，请检查已有标准；不能自动覆盖或补设。",
        {},
        409,
      );
    return;
  }
  throw new DomainError(
    "TASK_CRITERIA_NOT_FROZEN",
    hasPriorResearchResults(bundle)
      ? "该历史研究已有结果，但未预先冻结任务核查标准。不能补设标准或继续登记新结论；请使用 missing_criteria 报告恢复模式整理已有研究并披露方法限制。"
      : "必须先调用 criteria_freeze 冻结具体任务核查标准，再登记论断、共识、判断或保存报告。",
    { recoveryAllowed: hasPriorResearchResults(bundle) },
    409,
  );
}

export function missingCriteriaDisclosure(language: string): string {
  return language === "zh"
    ? "> **方法限制：任务核查标准未预先登记。** 本研究在形成结果前未登记任务核查标准，因此本报告只能接受事后独立检查，不能宣称满足预注册标准。"
    : "> **Method limitation: task-specific criteria were not registered in advance.** Criteria were not recorded before the research results. This report can receive retrospective independent review but cannot claim compliance with preregistered criteria.";
}
