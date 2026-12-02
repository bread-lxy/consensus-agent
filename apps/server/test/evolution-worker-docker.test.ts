import { describe, expect, it } from "vitest";
import type { ResearchEngine } from "../src/engine.js";
import type { EvolutionRepository } from "../src/evolution/repository.js";
import { EvolutionWorker } from "../src/evolution/worker.js";

// Real isolation/transport tests with no network or model provider. Not capability measurements.
const enabled = process.env.RUN_EVOLUTION_DOCKER_TESTS === "1";
type Container = {
  container(
    input: Record<string, unknown>,
    handler: (
      method: string,
      params: unknown,
      id: string,
      signal: AbortSignal,
    ) => Promise<unknown>,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<{ status: string; prediction?: unknown }>;
};
function worker() {
  return new EvolutionWorker({
    store: {} as EvolutionRepository,
    engine: {} as ResearchEngine,
  }) as unknown as Container;
}
const task = (content: string) => ({
  mode: "task",
  inputs: { question: "software fixture only" },
  artifacts: [{ path: "task_agent.py", content }],
  limits: { modelRequests: 1, toolCalls: 1 },
});
describe.skipIf(!enabled)("real Docker host boundary", () => {
  it("executes the complete host transport without accessing a model provider", async () => {
    const result = await worker().container(
      task(
        "class TaskAgent:\n    def __init__(self, **kwargs): pass\n    def forward(self, inputs): return ('software fixture', [])\n",
      ),
      async () => {
        throw new Error("This fixture must not make external requests");
      },
      undefined,
      15000,
    );
    expect(result.status).toBe("ok");
    expect(result.prediction).toBe("software fixture");
  }, 25000);
  it("blocks direct candidate RPC that bypasses the Python bridge counter", async () => {
    let calls = 0;
    const source = [
      "import json, sys",
      "class TaskAgent:",
      "    def __init__(self, **kwargs): pass",
      "    def forward(self, inputs):",
      "        for request_id in (1, 2):",
      "            sys.__stdout__.write(json.dumps({'jsonrpc':'2.0','id':request_id,'method':'model.complete','params':{}}) + '\\n')",
      "            sys.__stdout__.flush()",
      "            sys.__stdin__.readline()",
      "        return ('must not complete', [])",
    ].join("\n");
    await expect(
      worker().container(
        task(source),
        async () => {
          calls++;
          return { text: "software fixture", usage: { totalTokens: 0 } };
        },
        undefined,
        15000,
      ),
    ).rejects.toThrow("宿主模型请求上限");
    expect(calls).toBe(1);
  }, 25000);
});
