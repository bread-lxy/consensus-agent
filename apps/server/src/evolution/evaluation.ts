import type {
  Assessment,
  ResearchBundle,
  ResearchRepository,
} from "@consensus/contracts";
import {
  contextHash,
  dimensionKeys,
  EVALUATOR_VERSION,
  type EvaluationTaskset,
  evaluationTaskset,
  programmaticAssessment,
  RUBRIC_VERSION,
  STRATEGY_ACTIVATION_POLICY,
  tasksetHash,
  validateTasksetIsolation,
} from "../domain/index.js";

export interface ResearchPair {
  definitionId: string;
  baselineTaskId: string;
  candidateTaskId: string;
}
export interface ResearchComparison {
  ownerId: string;
  split: "dev" | "heldout";
  pairs: ResearchPair[];
  baselineStrategyId: string;
  candidateStrategyId: string;
  model: string;
  reviewerModel?: string;
  providerId: string;
  startedAt: string;
  tasksetVersion: string;
  tasksetHash: string;
  evaluatorVersion: string;
}
export interface ResearchComparisonResult {
  eligible: boolean;
  reasons: string[];
  expectedPairs: number;
  validatedPairs: number;
  baselineMean: number | null;
  candidateMean: number | null;
  meanGain: number | null;
  dimensionGains: Record<string, number>;
  taskIds: string[];
  interpretation: string;
}

function latest(bundle: ResearchBundle, kind: Assessment["kind"]) {
  return bundle.assessments
    .filter(
      (a) =>
        a.kind === kind &&
        a.revision === bundle.task.revision &&
        a.rubricVersion === RUBRIC_VERSION,
    )
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
}

function criteriaSignature(
  criteria: ResearchBundle["criteria"][number]["criteria"],
) {
  return JSON.stringify(
    criteria
      .map(({ id, dimension, description, verification, required }) => ({
        id,
        dimension,
        description,
        verification,
        required,
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  );
}

/** Read saved independent reviews and reproduce deterministic checks; never ask the optimizer to grade itself. */
function scores(
  bundle: ResearchBundle,
  comparison: ResearchComparison,
  strategyId: string,
  candidate: boolean,
  reasons: string[],
  now: Date,
): Record<string, number> | null {
  const prefix = `任务 ${bundle.task.id}`;
  const before = reasons.length;
  if (!["completed", "completed_with_gaps"].includes(bundle.task.status))
    reasons.push(`${prefix}未完成，失败任务不能从配对中删除。`);
  if (
    bundle.task.ownerId !== comparison.ownerId ||
    bundle.task.strategyVersion !== strategyId ||
    bundle.task.agentRevisionId !== strategyId ||
    bundle.task.model !== comparison.model ||
    bundle.task.modelBinding?.modelId !== comparison.model ||
    bundle.task.modelBinding?.providerId !== comparison.providerId ||
    !bundle.task.threadId ||
    !bundle.task.turnId
  )
    reasons.push(`${prefix}的账户、策略或冻结模型执行来源不匹配。`);
  if (
    !Number.isFinite(Date.parse(bundle.task.createdAt)) ||
    Date.parse(bundle.task.createdAt) < Date.parse(comparison.startedAt) ||
    Date.parse(bundle.task.updatedAt) > now.getTime()
  )
    reasons.push(`${prefix}的执行时间超出当前评测范围。`);
  if (!bundle.task.reportMarkdown.trim() || bundle.evidence.length === 0)
    reasons.push(`${prefix}缺少真实报告或原文证据。`);
  const program = latest(bundle, "programmatic");
  const independent = latest(bundle, "independent");
  if (!program || !independent) {
    reasons.push(`${prefix}缺少当前版本的程序检查或独立评审。`);
    return null;
  }
  const provenance = independent.provenance;
  if (
    !provenance?.isolated ||
    provenance.reviewerModel !==
      (comparison.reviewerModel ?? comparison.model) ||
    !provenance.reviewerThreadId ||
    !provenance.reviewerTurnId ||
    provenance.reviewerThreadId === bundle.task.threadId ||
    provenance.contextHash !== contextHash(bundle)
  ) {
    reasons.push(`${prefix}的独立评审隔离或研究材料指纹无效。`);
    return null;
  }
  if (
    independent.dimensions.length !== dimensionKeys.length ||
    new Set(independent.dimensions.map((d) => d.key)).size !==
      dimensionKeys.length ||
    independent.dimensions.some(
      (d) =>
        !dimensionKeys.includes(d.key as (typeof dimensionKeys)[number]) ||
        !Number.isInteger(d.score) ||
        d.score < 0 ||
        d.score > 4,
    )
  ) {
    reasons.push(`${prefix}缺少完整有效的六个维度成绩。`);
    return null;
  }
  if (candidate) {
    const reproduced = programmaticAssessment(bundle, now);
    if (
      !program.passed ||
      !reproduced.passed ||
      !independent.passed ||
      independent.findings.some((f) => f.severity === "error") ||
      independent.dimensions.some(
        (d) => d.score < STRATEGY_ACTIVATION_POLICY.minimumCandidateDimension,
      )
    )
      reasons.push(`${prefix}未通过候选版本的程序检查、独立评审或维度下限。`);
  }
  if (reasons.length !== before) return null;
  return Object.fromEntries(
    independent.dimensions.map((d) => [d.key, d.score]),
  );
}

/** Development and confirmation are separate calls, so confirmation evidence is never optimizer feedback. */
export async function evaluateResearchPairs(
  repo: Pick<ResearchRepository, "getBundle">,
  comparison: ResearchComparison,
  taskset: EvaluationTaskset = evaluationTaskset,
  now = new Date(),
): Promise<ResearchComparisonResult> {
  const definitions = taskset.tasks.filter((t) => t.split === comparison.split);
  const reasons = validateTasksetIsolation(taskset);
  const taskIds = comparison.pairs.flatMap((p) => [
    p.baselineTaskId,
    p.candidateTaskId,
  ]);
  const result: ResearchComparisonResult = {
    eligible: false,
    reasons,
    expectedPairs: definitions.length,
    validatedPairs: 0,
    baselineMean: null,
    candidateMean: null,
    meanGain: null,
    dimensionGains: {},
    taskIds,
    interpretation:
      "固定任务分区的观察性对照；不代表统计显著性、未来预测效果或投资收益。",
  };
  if (
    comparison.tasksetVersion !== taskset.version ||
    comparison.tasksetHash !== tasksetHash(taskset) ||
    comparison.evaluatorVersion !== EVALUATOR_VERSION
  )
    reasons.push("任务集或评估器版本与冻结的运行记录不一致。");
  if (
    !Number.isFinite(Date.parse(comparison.startedAt)) ||
    Date.parse(comparison.startedAt) > now.getTime()
  )
    reasons.push("评测开始时间无效。");
  if (
    comparison.pairs.length !== definitions.length ||
    new Set(comparison.pairs.map((p) => p.definitionId)).size !==
      definitions.length
  )
    reasons.push("评测必须包含分区中的全部唯一任务，不能选择性提交。");
  if (new Set(taskIds).size !== taskIds.length)
    reasons.push("同一执行任务被重复用于不同配对。");
  const observations: {
    baseline: Record<string, number>;
    candidate: Record<string, number>;
  }[] = [];
  for (const pair of comparison.pairs) {
    const definition = definitions.find((d) => d.id === pair.definitionId);
    if (!definition) {
      reasons.push(`任务 ${pair.definitionId} 不属于冻结的评测分区。`);
      continue;
    }
    try {
      const [baseline, candidate] = await Promise.all([
        repo.getBundle(pair.baselineTaskId),
        repo.getBundle(pair.candidateTaskId),
      ]);
      let validDefinition = true;
      for (const bundle of [baseline, candidate]) {
        if (
          bundle.task.question !== definition.question ||
          Date.parse(bundle.task.asOf) !== Date.parse(definition.asOf) ||
          bundle.criteria.length !== 1 ||
          criteriaSignature(bundle.criteria[0]!.criteria) !==
            criteriaSignature(definition.criteria)
        ) {
          reasons.push(
            `任务 ${bundle.task.id} 未使用冻结的问题、截止时间或核查标准。`,
          );
          validDefinition = false;
        }
      }
      const b = scores(
        baseline,
        comparison,
        comparison.baselineStrategyId,
        false,
        reasons,
        now,
      );
      const c = scores(
        candidate,
        comparison,
        comparison.candidateStrategyId,
        true,
        reasons,
        now,
      );
      if (validDefinition && b && c)
        observations.push({ baseline: b, candidate: c });
    } catch {
      reasons.push(`任务 ${pair.definitionId} 的完整执行材料无法读取。`);
    }
  }
  result.validatedPairs = observations.length;
  if (observations.length !== definitions.length)
    reasons.push("存在缺失或无效的真实配对成绩。");
  if (observations.length) {
    const mean = (values: number[]) =>
      values.reduce((a, b) => a + b, 0) / values.length;
    result.baselineMean = mean(
      observations.flatMap((r) => dimensionKeys.map((k) => r.baseline[k]!)),
    );
    result.candidateMean = mean(
      observations.flatMap((r) => dimensionKeys.map((k) => r.candidate[k]!)),
    );
    result.meanGain = result.candidateMean - result.baselineMean;
    result.dimensionGains = Object.fromEntries(
      dimensionKeys.map((k) => [
        k,
        mean(observations.map((r) => r.candidate[k]! - r.baseline[k]!)),
      ]),
    );
    if (
      result.meanGain <
      STRATEGY_ACTIVATION_POLICY.minimumSplitMeanGain - 1e-9
    )
      reasons.push("平均改善未达到预先规定的 0.1 分。");
    if (
      Object.values(result.dimensionGains).some(
        (gain) =>
          gain <
          -STRATEGY_ACTIVATION_POLICY.maximumDimensionMeanRegression - 1e-9,
      )
    )
      reasons.push("至少一个维度平均下降超过 0.25 分。");
  }
  result.reasons = [...new Set(reasons)];
  result.eligible = result.reasons.length === 0;
  return result;
}
