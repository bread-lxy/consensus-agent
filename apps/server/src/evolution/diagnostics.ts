import { EvolutionDiagnostics } from "@consensus/contracts";
import { hyperagentsCommit } from "./cloud.js";
import type { WorkerResult } from "./execution.js";

// Fixed software fixtures: no user materials, models, evaluation scores or releases.
const meta = `from pathlib import Path
class MetaAgent:
    def __init__(self, **kwargs): pass
    def forward(self, repo_path, eval_path, iterations_left=None):
        generation = 1
        source = Path(__file__)
        source.write_text(source.read_text().replace(f"generation = {generation}", f"generation = {generation + 1}"))
        Path(repo_path, 'policies').mkdir(exist_ok=True)
        Path(repo_path, 'policies/generation.txt').write_text(str(generation))
`;
const task = `from pathlib import Path
class TaskAgent:
    def __init__(self, **kwargs): pass
    def forward(self, inputs):
        return {'generation': int(Path('/candidate/policies/generation.txt').read_text())}, []
`;

export async function diagnoseExecution(
  execute: (input: Record<string, unknown>) => Promise<WorkerResult>,
): Promise<EvolutionDiagnostics> {
  const started = Date.now();
  const limits = { modelRequests: 1, toolCalls: 1, tokens: 1 };
  const first = await execute({
    mode: "meta",
    limits,
    artifacts: [
      { path: "meta_agent.py", content: meta },
      { path: "task_agent.py", content: task },
    ],
  });
  const firstGeneration = first.artifacts?.find(
    (item) => item.path === "policies/generation.txt",
  )?.content;
  const second = await execute({
    mode: "meta",
    limits,
    artifacts: first.artifacts,
  });
  const secondGeneration = second.artifacts?.find(
    (item) => item.path === "policies/generation.txt",
  )?.content;
  const research = await execute({
    mode: "task",
    limits,
    artifacts: second.artifacts,
    inputs: { purpose: "software-functional-check" },
  });
  if (
    firstGeneration !== "1" ||
    secondGeneration !== "2" ||
    (research.prediction as { generation?: number })?.generation !== 2 ||
    [first, second, research].some(
      (result) => result.upstreamCommit !== hyperagentsCommit,
    )
  )
    throw new Error("云端功能检查未通过，请稍后重试");
  return EvolutionDiagnostics.parse({
    checkedAt: new Date().toISOString(),
    durationMs: Date.now() - started,
    modelRequests: 0,
    upstreamCommit: hyperagentsCommit,
    checks: { research: true, modification: true, inheritance: true },
  });
}
