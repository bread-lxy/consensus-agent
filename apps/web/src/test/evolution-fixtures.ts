import type {
  AgentRevision,
  EvolutionEvaluation,
  EvolutionOverview,
  EvolutionRun,
} from "@consensus/contracts";
// These records exercise the interface only. They are never persisted as research results.
export const evolutionId = (value: number) =>
  `00000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
const now = "2026-12-02T00:00:00.000Z";
export const testRevision: AgentRevision = {
  id: evolutionId(1),
  ownerId: evolutionId(9),
  parentId: null,
  name: "测试基线",
  rationale: "仅供界面测试的基线记录。",
  instructions: "仅供测试的研究指令。",
  artifacts: [
    { path: "task_agent.py", content: "# baseline task fixture" },
    { path: "meta_agent.py", content: "# baseline meta fixture" },
  ],
  contentHash: "a".repeat(64),
  upstreamCommit: "c".repeat(40),
  status: "baseline",
  createdAt: now,
  sourceRunId: null,
  generation: 0,
  approval: null,
};
export const testCandidate: AgentRevision = {
  ...testRevision,
  id: evolutionId(2),
  name: "测试候选",
  parentId: testRevision.id,
  contentHash: "b".repeat(64),
  status: "accepted",
  generation: 1,
  sourceRunId: evolutionId(3),
  artifacts: [
    { path: "task_agent.py", content: "# candidate task fixture" },
    { path: "meta_agent.py", content: "# baseline meta fixture" },
  ],
};
export const testEvaluation: EvolutionEvaluation = {
  eligible: true,
  reasons: [],
  expectedPairs: 2,
  validatedPairs: 2,
  baselineMean: 0.5,
  candidateMean: 0.6,
  meanGain: 0.1,
  dimensionGains: { evidence: 0.1 },
  taskIds: [],
  interpretation: "界面测试数据，不代表研究能力。",
};
const binding = {
  selection: { mode: "auto" as const },
  providerId: "fixture",
  modelId: "test-model",
  configurationHash: "c".repeat(64),
};
export const testRun: EvolutionRun = {
  id: evolutionId(3),
  ownerId: evolutionId(9),
  version: 1,
  objective: "检查来源独立性处理的测试计划",
  mode: "recursive",
  status: "running",
  phase: "development",
  baselineRevisionId: testRevision.id,
  incumbentRevisionId: testCandidate.id,
  models: { research: binding, improver: binding, reviewer: binding },
  tasksetVersion: "fixture-v1",
  tasksetHash: "d".repeat(64),
  evaluatorVersion: "fixture-eval-v1",
  budget: {
    maxGenerations: 2,
    candidatesPerGeneration: 1,
    maxModelRequests: 200,
    maxTokens: 2000000,
    maxToolCalls: 300,
    maxWallTimeMinutes: 120,
    maxRevisions: 3,
  },
  usage: { modelRequests: 3, tokens: 1200, toolCalls: 2, elapsedMs: 60000 },
  generation: 1,
  candidates: [
    {
      id: evolutionId(5),
      revisionId: testCandidate.id,
      parentRevisionId: testRevision.id,
      generation: 1,
      status: "accepted",
      pairs: [],
      evaluation: testEvaluation,
      error: null,
    },
  ],
  confirmation: null,
  metaEvaluation: null,
  experienceIds: [],
  createdAt: now,
  updatedAt: now,
  startedAt: now,
  completedAt: null,
  error: null,
  pauseReason: null,
};
export function evolutionFixture(
  overrides: Partial<EvolutionOverview> = {},
): EvolutionOverview {
  return structuredClone({
    available: true,
    message: "界面测试环境",
    activeRevisionId: testRevision.id,
    revisions: [testRevision, testCandidate],
    runs: [testRun],
    experiences: [],
    ...overrides,
  });
}
