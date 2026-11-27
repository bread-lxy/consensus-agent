import type {
  Evidence,
  ResearchEvent,
  StrategyVersion,
} from "@consensus/contracts";
import type { EvaluationInspection } from "../api";

export const source: Evidence = {
  id: "11111111-1111-4111-8111-111111111111",
  taskId: "22222222-2222-4222-8222-222222222222",
  url: "https://example.org/annual-report",
  title: "测试用年度报告",
  publisher: "测试发布者",
  publishedAt: "2026-10-01T00:00:00.000Z",
  retrievedAt: "2026-11-27T00:00:00.000Z",
  sourceGroup: "test-primary",
  contentHash: "a".repeat(64),
  content: "",
  excerpt: "测试用简短摘录",
  directed: false,
  kind: "web",
  metadata: {},
};
export const strategy: StrategyVersion = {
  id: "candidate-test",
  name: "测试用候选策略",
  instructions: "仅用于组件测试的指令",
  status: "candidate",
  createdAt: "2026-11-27T00:00:00.000Z",
  parentId: "baseline-test",
  rationale: "仅用于组件测试的调整依据",
  evaluation: null,
};
export function event(
  id: string,
  type: string,
  data: Record<string, unknown>,
): ResearchEvent {
  return {
    id,
    taskId: source.taskId,
    type,
    timestamp: "2026-11-27T00:00:00.000Z",
    data,
  };
}
export function evaluation(eligible = false): EvaluationInspection {
  const split = {
    pairs: 1,
    baselineMean: 3,
    candidateMean: 3.5,
    meanGain: 0.5,
    dimensionGains: {},
  };
  return {
    run: {
      id: "run-test",
      candidateStrategyId: strategy.id,
      baselineStrategyId: "baseline-test",
      tasksetVersion: "test-only",
      evaluatorVersion: "test-only",
      generationModel: "test-model",
      reviewerModel: "test-model",
      startedAt: "2026-11-27T00:00:00.000Z",
      completedAt: eligible ? "2026-11-27T01:00:00.000Z" : null,
      budget: { maxToolCalls: 180, maxTokens: 300000, maxRevisions: 3 },
      pairs: [
        {
          definitionId: "test-dev",
          split: "dev",
          baselineTaskId: "baseline-1",
          candidateTaskId: "candidate-1",
        },
        {
          definitionId: "test-heldout",
          split: "heldout",
          baselineTaskId: "baseline-2",
          candidateTaskId: "candidate-2",
        },
      ],
      candidateInstructionsHash: "a".repeat(64),
      baselineInstructionsHash: "b".repeat(64),
      tasksetHash: "c".repeat(64),
      optimizerSawHoldout: false,
    },
    statuses: [
      { id: "baseline-1", status: "completed" },
      { id: "candidate-1", status: "completed_with_gaps" },
      { id: "baseline-2", status: eligible ? "completed" : "failed" },
      {
        id: "candidate-2",
        status: eligible ? "completed" : "waiting_provider",
      },
    ],
    eligibility: {
      eligible,
      reasons: eligible ? [] : ["存在缺失的真实任务成绩，不能启用策略。"],
      summary: {
        tasksetVersion: "test-only",
        expectedPairs: 2,
        validatedPairs: eligible ? 2 : 1,
        dev: split,
        heldout: eligible
          ? split
          : {
              pairs: 0,
              baselineMean: null,
              candidateMean: null,
              meanGain: null,
              dimensionGains: {},
            },
        interpretation: "测试结果仅用于验证界面行为。",
      },
    },
  };
}
