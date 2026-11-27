import type {
  Assessment,
  ResearchBundle,
  ResearchRepository,
  StrategyVersion,
} from "@consensus/contracts";
import { z } from "zod";
import tasksetData from "../../../../evals/tasks.v1.json" with { type: "json" };
import {
  EVALUATOR_VERSION,
  programmaticAssessment,
  RUBRIC_VERSION,
} from "./assessment.js";
import { contextHash, sha256 } from "./integrity.js";
import {
  dimensionKeys,
  taskCriteriaInputSchema,
  timestampSchema,
} from "./schemas.js";
import type { IndependentAssessment } from "./service.js";

export const evaluationTaskDefinitionSchema = z
  .object({
    id: z.string().min(3),
    split: z.enum(["dev", "heldout"]),
    entityId: z.string().min(2),
    title: z.string().min(3),
    question: z.string().min(20),
    asOf: timestampSchema,
    criteria: taskCriteriaInputSchema.shape.criteria,
  })
  .strict();
export const evaluationTasksetSchema = z
  .object({
    version: z.string().min(3),
    status: z.literal("definitions_only"),
    description: z.string(),
    tasks: z.array(evaluationTaskDefinitionSchema).min(24),
  })
  .strict();
export type EvaluationTaskset = z.infer<typeof evaluationTasksetSchema>;
export const evaluationTaskset = evaluationTasksetSchema.parse(tasksetData);
export function validateTasksetIsolation(taskset: EvaluationTaskset): string[] {
  const problems: string[] = [];
  if (new Set(taskset.tasks.map((t) => t.id)).size !== taskset.tasks.length)
    problems.push("任务定义 ID 重复。");
  const dev = taskset.tasks.filter((t) => t.split === "dev"),
    holdout = taskset.tasks.filter((t) => t.split === "heldout");
  if (dev.length < 12 || holdout.length < 12)
    problems.push("开发集和留出集各至少需要 12 个任务。");
  const developmentEntities = new Set(dev.map((t) => t.entityId));
  if (holdout.some((t) => developmentEntities.has(t.entityId)))
    problems.push("开发集和留出集存在相同公司实体。");
  if (
    new Set(taskset.tasks.map((t) => t.entityId)).size !== taskset.tasks.length
  )
    problems.push(
      "当前任务集要求每个公司实体只出现一次，防止相关任务重复充当独立样本。",
    );
  return problems;
}
export function tasksetHash(
  taskset: EvaluationTaskset = evaluationTaskset,
): string {
  return sha256(JSON.stringify(taskset));
}
export const strategyEvaluationRunSchema = z
  .object({
    id: z.string().min(1),
    candidateStrategyId: z.string().min(1),
    baselineStrategyId: z.string().min(1),
    tasksetVersion: z.string().min(1),
    evaluatorVersion: z.string().min(1),
    generationModel: z.string().min(1),
    reviewerModel: z.string().min(1),
    startedAt: timestampSchema,
    completedAt: timestampSchema.nullable(),
    budget: z
      .object({
        maxToolCalls: z.number().int().positive(),
        maxTokens: z.number().int().positive(),
        maxRevisions: z.number().int().min(0).max(3),
      })
      .strict(),
    pairs: z
      .array(
        z
          .object({
            definitionId: z.string().min(1),
            split: z.enum(["dev", "heldout"]),
            baselineTaskId: z.string().uuid(),
            candidateTaskId: z.string().uuid(),
          })
          .strict(),
      )
      .max(1000),
    candidateInstructionsHash: z.string().regex(/^[a-f0-9]{64}$/),
    baselineInstructionsHash: z.string().regex(/^[a-f0-9]{64}$/),
    tasksetHash: z.string().regex(/^[a-f0-9]{64}$/),
    optimizerSawHoldout: z.boolean(),
  })
  .strict();
export type StrategyEvaluationRun = z.infer<typeof strategyEvaluationRunSchema>;
export interface StrategyEvaluationRepository extends ResearchRepository {
  getStrategy(id: string): Promise<StrategyVersion | null>;
  getStrategyEvaluationRun(id: string): Promise<StrategyEvaluationRun | null>;
  listStrategyEvaluationRuns(
    tasksetVersion: string,
  ): Promise<StrategyEvaluationRun[]>;
}
export const STRATEGY_ACTIVATION_POLICY = Object.freeze({
  minimumSplitMeanGain: 0.1,
  maximumDimensionMeanRegression: 0.25,
  minimumCandidateDimension: 3,
});
interface SplitSummary {
  pairs: number;
  baselineMean: number | null;
  candidateMean: number | null;
  meanGain: number | null;
  dimensionGains: Record<string, number>;
}
export interface StrategyEligibility {
  eligible: boolean;
  reasons: string[];
  summary: {
    tasksetVersion: string;
    expectedPairs: number;
    validatedPairs: number;
    dev: SplitSummary;
    heldout: SplitSummary;
    interpretation: string;
  };
}
function criteriaSignature(bundle: ResearchBundle): string {
  return JSON.stringify(
    (bundle.criteria[0]?.criteria ?? [])
      .map((c) => ({
        id: c.id,
        dimension: c.dimension,
        description: c.description,
        verification: c.verification,
        required: c.required,
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  );
}
function expectedCriteriaSignature(
  criteria: EvaluationTaskset["tasks"][number]["criteria"],
): string {
  return JSON.stringify(
    criteria
      .map((c) => ({
        id: c.id,
        dimension: c.dimension,
        description: c.description,
        verification: c.verification,
        required: c.required,
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  );
}
function latestAssessment(
  bundle: ResearchBundle,
  kind: Assessment["kind"],
): Assessment | undefined {
  return bundle.assessments
    .filter(
      (a) =>
        a.kind === kind &&
        a.revision === bundle.task.revision &&
        a.rubricVersion === RUBRIC_VERSION,
    )
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
}
function readScores(
  bundle: ResearchBundle,
  run: StrategyEvaluationRun,
  strategyId: string,
  role: string,
  reasons: string[],
  now: Date,
): Record<string, number> | null {
  const prefix = `${role}任务 ${bundle.task.id}`;
  if (!["completed", "completed_with_gaps"].includes(bundle.task.status))
    reasons.push(`${prefix}没有完整结束，失败和中断不能从评测中删去。`);
  if (
    bundle.task.strategyVersion !== strategyId ||
    bundle.task.model !== run.generationModel ||
    !bundle.task.threadId ||
    !bundle.task.turnId
  )
    reasons.push(`${prefix}缺少匹配策略、模型或实际执行上下文记录。`);
  if (!bundle.task.reportMarkdown.trim() || !bundle.evidence.length)
    reasons.push(`${prefix}缺少实际报告或原文证据。`);
  const program = latestAssessment(bundle, "programmatic"),
    independent = latestAssessment(bundle, "independent") as
      | IndependentAssessment
      | undefined;
  if (!program || !independent) {
    reasons.push(`${prefix}缺少当前研究版本的程序评估或独立复核。`);
    return null;
  }
  if (
    !independent.provenance?.isolated ||
    independent.provenance.reviewerModel !== run.reviewerModel ||
    !independent.provenance.reviewerThreadId ||
    !independent.provenance.reviewerTurnId ||
    independent.provenance.reviewerThreadId === bundle.task.threadId ||
    independent.provenance.contextHash !== contextHash(bundle)
  ) {
    reasons.push(`${prefix}的独立复核来源、隔离上下文或研究材料指纹无效。`);
    return null;
  }
  if (
    independent.dimensions.length !== 6 ||
    new Set(independent.dimensions.map((d) => d.key)).size !== 6 ||
    independent.dimensions.some(
      (d) =>
        !dimensionKeys.includes(d.key as (typeof dimensionKeys)[number]) ||
        !Number.isInteger(d.score) ||
        d.score < 0 ||
        d.score > 4,
    )
  ) {
    reasons.push(`${prefix}缺少合法的六维独立复核成绩。`);
    return null;
  }
  const reproduced = programmaticAssessment(bundle, now);
  if (
    role === "候选" &&
    (!program.passed ||
      !reproduced.passed ||
      !independent.passed ||
      independent.findings.some((f) => f.severity === "error") ||
      independent.dimensions.some(
        (d) => d.score < STRATEGY_ACTIVATION_POLICY.minimumCandidateDimension,
      ))
  ) {
    reasons.push(
      `${prefix}存在未通过的程序检查、独立标准或关键维度，不能用其他维度的高分抵消。`,
    );
  }
  return Object.fromEntries(
    independent.dimensions.map((d) => [d.key, d.score]),
  );
}
/** Read-only activation gate. Only the trusted API may persist an active strategy after this succeeds. */
export async function evaluateStrategyCandidate(
  repo: StrategyEvaluationRepository,
  candidateId: string,
  runId: string,
  taskset: EvaluationTaskset = evaluationTaskset,
  now = new Date(),
): Promise<StrategyEligibility> {
  const reasons = validateTasksetIsolation(taskset);
  const blank = (): SplitSummary => ({
    pairs: 0,
    baselineMean: null,
    candidateMean: null,
    meanGain: null,
    dimensionGains: {},
  });
  const summary: StrategyEligibility["summary"] = {
    tasksetVersion: taskset.version,
    expectedPairs: taskset.tasks.length,
    validatedPairs: 0,
    dev: blank(),
    heldout: blank(),
    interpretation:
      "这是固定任务分区上的观察性启用检查；未估计总体显著性、未来预测能力或投资收益。",
  };
  const [candidate, rawRun] = await Promise.all([
    repo.getStrategy(candidateId),
    repo.getStrategyEvaluationRun(runId),
  ]);
  if (!candidate || candidate.status !== "candidate")
    return {
      eligible: false,
      reasons: ["待启用策略不存在或不是候选状态。"],
      summary,
    };
  const parsed = strategyEvaluationRunSchema.safeParse(rawRun);
  if (!parsed.success)
    return {
      eligible: false,
      reasons: [
        "评测运行记录缺失或未包含完整的模型、预算、策略指纹和执行任务。",
      ],
      summary,
    };
  const run = parsed.data;
  const baseline = await repo.getStrategy(run.baselineStrategyId);
  if (
    !baseline ||
    baseline.status !== "active" ||
    candidate.parentId !== baseline.id
  )
    reasons.push("对照策略不是当前有效父策略；需要重新对照当前生产策略。");
  if (
    run.candidateStrategyId !== candidate.id ||
    run.tasksetVersion !== taskset.version ||
    run.tasksetHash !== tasksetHash(taskset) ||
    run.evaluatorVersion !== EVALUATOR_VERSION
  )
    reasons.push("策略、任务集或评估版本与冻结的运行记录不一致。");
  if (
    run.candidateInstructionsHash !== sha256(candidate.instructions) ||
    (baseline && run.baselineInstructionsHash !== sha256(baseline.instructions))
  )
    reasons.push("策略指令在评测后发生改变，成绩不能转移到修改后的策略。");
  if (
    !run.completedAt ||
    Date.parse(run.completedAt) < Date.parse(run.startedAt) ||
    Date.parse(run.completedAt) > now.getTime() ||
    Date.parse(run.startedAt) > now.getTime()
  )
    reasons.push("评测尚未完成或执行时间记录无效。");
  if (run.optimizerSawHoldout)
    reasons.push("候选优化器已经看过留出结果，不能再把该分区当作确认性检验。");
  const otherRuns = await repo.listStrategyEvaluationRuns(taskset.version);
  if (
    otherRuns.some(
      (other) =>
        other.id !== run.id &&
        other.completedAt &&
        Date.parse(other.completedAt) <= Date.parse(run.startedAt),
    )
  )
    reasons.push(
      "该版本留出集已用于先前的确认性运行，需要新任务集后再确认改进。",
    );
  if (
    run.pairs.length !== taskset.tasks.length ||
    new Set(run.pairs.map((p) => p.definitionId)).size !== taskset.tasks.length
  )
    reasons.push("运行没有包含任务集的全部唯一配对，不能选择性提交成功任务。");
  const executionIds = run.pairs.flatMap((p) => [
    p.baselineTaskId,
    p.candidateTaskId,
  ]);
  if (new Set(executionIds).size !== executionIds.length)
    reasons.push("同一个执行任务被重复充当不同对照或候选结果。");
  const observations: Record<
    "dev" | "heldout",
    { baseline: Record<string, number>; candidate: Record<string, number> }[]
  > = { dev: [], heldout: [] };
  for (const pair of run.pairs) {
    const definition = taskset.tasks.find((t) => t.id === pair.definitionId);
    if (!definition || definition.split !== pair.split) {
      reasons.push(`任务 ${pair.definitionId} 的分区与冻结清单不一致。`);
      continue;
    }
    try {
      const [baselineBundle, candidateBundle] = await Promise.all([
        repo.getBundle(pair.baselineTaskId),
        repo.getBundle(pair.candidateTaskId),
      ]);
      for (const bundle of [baselineBundle, candidateBundle]) {
        if (
          bundle.task.question !== definition.question ||
          Date.parse(bundle.task.asOf) !== Date.parse(definition.asOf)
        )
          reasons.push(
            `执行任务 ${bundle.task.id} 未使用清单中的原题和截止时间。`,
          );
        if (
          bundle.criteria.length !== 1 ||
          criteriaSignature(bundle) !==
            expectedCriteriaSignature(definition.criteria)
        )
          reasons.push(
            `执行任务 ${bundle.task.id} 的冻结标准与评测任务定义不同。`,
          );
        if (
          Date.parse(bundle.task.createdAt) < Date.parse(run.startedAt) ||
          (run.completedAt &&
            Date.parse(bundle.task.updatedAt) > Date.parse(run.completedAt))
        )
          reasons.push(
            `执行任务 ${bundle.task.id} 不在当前评测运行的时间范围内。`,
          );
      }
      const b = readScores(
        baselineBundle,
        run,
        run.baselineStrategyId,
        "对照",
        reasons,
        now,
      );
      const c = readScores(
        candidateBundle,
        run,
        candidateId,
        "候选",
        reasons,
        now,
      );
      if (b && c) observations[pair.split].push({ baseline: b, candidate: c });
    } catch (error) {
      reasons.push(
        `任务 ${pair.definitionId} 无法读取完整执行证据：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  for (const split of ["dev", "heldout"] as const) {
    const rows = observations[split],
      result = summary[split];
    result.pairs = rows.length;
    if (!rows.length) continue;
    const average = (values: number[]) =>
      values.reduce((a, b) => a + b, 0) / values.length;
    result.baselineMean = average(
      rows.flatMap((row) => dimensionKeys.map((key) => row.baseline[key]!)),
    );
    result.candidateMean = average(
      rows.flatMap((row) => dimensionKeys.map((key) => row.candidate[key]!)),
    );
    result.meanGain = result.candidateMean - result.baselineMean;
    result.dimensionGains = Object.fromEntries(
      dimensionKeys.map((key) => [
        key,
        average(rows.map((row) => row.candidate[key]! - row.baseline[key]!)),
      ]),
    );
    if (rows.length !== taskset.tasks.filter((t) => t.split === split).length)
      reasons.push(`${split} 分区的评测覆盖不完整。`);
    if (
      result.meanGain <
      STRATEGY_ACTIVATION_POLICY.minimumSplitMeanGain - 1e-9
    )
      reasons.push(`${split} 分区观察到的平均改善未达到预先规定的 0.1 分。`);
    if (
      Object.values(result.dimensionGains).some(
        (gain) =>
          gain <
          -STRATEGY_ACTIVATION_POLICY.maximumDimensionMeanRegression - 1e-9,
      )
    )
      reasons.push(`${split} 分区至少一个维度平均下降超过 0.25 分。`);
  }
  summary.validatedPairs = summary.dev.pairs + summary.heldout.pairs;
  if (summary.validatedPairs !== taskset.tasks.length)
    reasons.push("存在缺失的真实任务成绩，不能启用策略。");
  return {
    eligible: reasons.length === 0,
    reasons: [...new Set(reasons)],
    summary,
  };
}
