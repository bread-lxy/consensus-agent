import { randomUUID } from "node:crypto";
import type {
  AgentRevision,
  EvolutionRun,
  ImprovementExperience,
} from "@consensus/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Repository } from "../src/db/repository.js";
import { ResearchService } from "../src/domain/index.js";
import { ResearchNotebook } from "../src/domain/research.js";
import type { ResearchEngine } from "../src/engine.js";
import {
  type EvolutionRepository,
  revisionHash,
} from "../src/evolution/repository.js";
import { EvolutionService } from "../src/evolution/service.js";
import type {
  EvolutionWorker,
  ProposalInput,
} from "../src/evolution/worker.js";
import {
  claimInput,
  consensusInput,
  fixtureReview,
  MemoryRepository,
  makeEvidence,
  QUOTE,
  reviewer,
} from "./domain-fixtures.js";

// Explicit software fixtures exercise persistence and review gates, not model capability.
class ResearchMemory extends MemoryRepository {
  async listEvents(taskId: string) {
    return this.events.filter((event) => event.taskId === taskId);
  }
}
class EvolutionMemory {
  revisions = new Map<string, AgentRevision>();
  runs = new Map<string, EvolutionRun>();
  experiences = new Map<string, ImprovementExperience>();
  active = new Map<string, string>();
  confirmation = new Map<string, string>();
  constructor(readonly repo: ResearchMemory) {}
  async ensureBaseline(ownerId: string) {
    const existing = [...this.revisions.values()].find(
      (revision) =>
        revision.ownerId === ownerId && revision.status === "baseline",
    );
    if (existing) return structuredClone(existing);
    const body = {
      instructions: "Software fixture research instructions.",
      upstreamCommit: "a".repeat(40),
      artifacts: [
        { path: "task_agent.py", content: "# software fixture task" },
        { path: "meta_agent.py", content: "# software fixture meta" },
      ],
    };
    const revision: AgentRevision = {
      id: randomUUID(),
      ownerId,
      parentId: null,
      name: "Software baseline",
      rationale: "Software fixture",
      ...body,
      contentHash: revisionHash(body),
      status: "baseline",
      createdAt: new Date().toISOString(),
      sourceRunId: null,
      generation: 0,
      approval: null,
    };
    this.revisions.set(revision.id, revision);
    this.active.set(ownerId, revision.id);
    return structuredClone(revision);
  }
  async activeRevision(ownerId: string) {
    const id = this.active.get(ownerId);
    return id ? this.getRevision(ownerId, id) : null;
  }
  async getRevision(ownerId: string, id: string) {
    const value = this.revisions.get(id);
    return value?.ownerId === ownerId ? structuredClone(value) : null;
  }
  async listRevisions(ownerId: string) {
    return structuredClone(
      [...this.revisions.values()].filter((value) => value.ownerId === ownerId),
    );
  }
  async saveRevision(value: AgentRevision) {
    this.revisions.set(value.id, structuredClone(value));
    return structuredClone(value);
  }
  async getRun(ownerId: string, id: string) {
    const value = this.runs.get(id);
    return value?.ownerId === ownerId ? structuredClone(value) : null;
  }
  async listRuns(ownerId?: string) {
    return structuredClone(
      [...this.runs.values()].filter(
        (run) => !ownerId || run.ownerId === ownerId,
      ),
    );
  }
  async saveRun(value: EvolutionRun) {
    const saved = structuredClone(value);
    saved.version++;
    this.runs.set(saved.id, saved);
    return structuredClone(saved);
  }
  async withRunLock<T>(id: string, work: () => Promise<T>) {
    return this.repo.withLock(id, work);
  }
  async appendExperience(value: ImprovementExperience) {
    const prior = [...this.experiences.values()].find(
      (item) =>
        item.ownerId === value.ownerId &&
        item.fingerprint === value.fingerprint,
    );
    if (prior) return structuredClone(prior);
    this.experiences.set(value.id, structuredClone(value));
    return structuredClone(value);
  }
  async listExperiences(ownerId: string) {
    return structuredClone(
      [...this.experiences.values()].filter((item) => item.ownerId === ownerId),
    );
  }
  async reserveConfirmation(ownerId: string, version: string, runId: string) {
    const key = ownerId + ":" + version,
      previous = this.confirmation.get(key);
    if (previous && previous !== runId)
      throw new Error("Confirmation already consumed");
    this.confirmation.set(key, runId);
  }
  async activate(ownerId: string, id: string, hash: string) {
    const revision = await this.getRevision(ownerId, id);
    if (
      !revision ||
      revision.contentHash !== hash ||
      (revision.status !== "baseline" && !revision.approval)
    )
      throw new Error("Not approved");
    this.active.set(ownerId, id);
    return revision;
  }
}
async function fixture() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-27T12:00:00.000Z"));
  const repo = new ResearchMemory(),
    store = new EvolutionMemory(repo),
    ownerId = randomUUID();
  const calls: ProposalInput[] = [];
  const connection = {
    providerId: "fixture-provider",
    model: "fixture-generator",
    apiKey: "software-fixture",
    baseUrl: "https://example.org/v1",
    protocol: "openai_compatible" as const,
    adapter: "generic" as const,
  };
  const selection = {
    mode: "explicit" as const,
    source: "custom" as const,
    providerId: connection.providerId,
    modelId: connection.model,
  };
  const worker = {
    status: async () => ({ available: true, message: "Software fixture" }),
    propose: async (input: ProposalInput) => {
      calls.push(structuredClone({ ...input, signal: undefined }));
      return {
        name: "Fixture child " + calls.length,
        rationale: "Software fixture only",
        instructions: input.parent.instructions,
        artifacts: input.parent.artifacts.map((artifact) => ({
          ...artifact,
          content:
            artifact.path === "meta_agent.py" && input.run.mode !== "recursive"
              ? input.meta.artifacts.find(
                  (item) => item.path === artifact.path,
                )!.content
              : artifact.content + "\n# fixture child " + calls.length,
        })),
        usage: { modelRequests: 0, tokens: 0, toolCalls: 0, elapsedMs: 0 },
      };
    },
  };
  let execute = true;
  const engine = {
    assertEvolutionReady: async () => undefined,
    strategyModel: async () => ({ selection, connection }),
    enqueue: async (id: string) => {
      if (!execute) {
        await repo.updateTask(id, { status: "queued" });
        return;
      }
      const task = (await repo.getTask(id))!;
      await repo.updateTask(id, {
        threadId: randomUUID(),
        turnId: randomUUID(),
        model: connection.model,
        modelBinding: {
          providerId: connection.providerId,
          modelId: connection.model,
          source: "custom",
          displayName: "Fixture",
          selectedBy: selection,
          boundAt: new Date().toISOString(),
        },
      });
      const mapping = await repo.getSetting<{ role: string }>(
        "evolution-task:" + id,
      );
      const service = new ResearchService(repo);
      const notebook = new ResearchNotebook(repo);
      await notebook.saveSamplingPlan(id, {
        objective: "软件测试研究",
        propositions: ["行业需求增长"],
        actorTypes: ["行业机构"],
        regions: ["全球"],
        period: "2026年",
        sourceTypes: ["原始披露"],
        inclusionRules: ["截止时间以前的公开资料"],
        exclusionRules: ["无法确定出处的转载"],
      });
      const proposition = await notebook.saveProposition(id, {
        label: "行业需求增长",
        scope: {
          entity: "行业",
          metric: "需求",
          geography: "全球",
          period: "2026年",
          direction: "增长",
        },
      });
      const evidence = makeEvidence(id);
      await repo.saveEntity("evidence", evidence);
      const claim = await service.addClaim(id, {
        ...claimInput(evidence.id),
        propositionId: proposition.id,
      });
      await service.freezeConsensus(id, consensusInput([claim.id]));
      const statement = "软件测试公开样本仅有一家主体，不能代表市场。";
      const outline = await notebook.saveOutline(id, {
        title: "软件测试研究",
        sections: [
          {
            heading: "公开观点",
            question: "来源如何描述需求？",
            keyClaims: [{ statement, evidenceIds: [evidence.id] }],
            gaps: ["样本范围有限"],
          },
        ],
      });
      await service.saveReport(id, `${statement}[evidence:${evidence.id}]`);
      await service.assess(task.id);
      const request = await service.prepareIndependentReview(task.id);
      await service.saveIndependentReview(
        task.id,
        request,
        {
          ...fixtureReview(
            await repo.getBundle(task.id),
            mapping?.role === "candidate" ? 4 : 3,
          ),
          claimAudits: [
            {
              outlineClaimId: outline.sections[0]!.keyClaims[0]!.id,
              statement,
              verdict: "supported",
              reason: "软件fixture原始引文核查",
              evidenceLocations: [{ evidenceId: evidence.id, quote: QUOTE }],
            },
          ],
        },
        { ...reviewer(), model: connection.model },
      );
      await repo.updateTask(id, { status: "completed" });
    },
    cancel: async (id: string) => {
      await repo.updateTask(id, { status: "cancelled" });
    },
    pauseEvolutionTask: async (id: string) => {
      await repo.updateTask(id, { status: "interrupted" });
    },
  };
  const service = new EvolutionService({
    databaseUrl: "postgres://software-fixture.invalid/db",
    dataDir: "D:/software-fixture",
    repo: repo as unknown as Repository,
    store: store as unknown as EvolutionRepository,
    worker: worker as unknown as EvolutionWorker,
    engine: engine as unknown as ResearchEngine,
  });
  const advance = async (id: string) =>
    (
      service as unknown as {
        advance(
          ownerId: string,
          id: string,
          signal: AbortSignal,
        ): Promise<void>;
      }
    ).advance(ownerId, id, new AbortController().signal);
  const start = (mode: EvolutionRun["mode"] = "recursive") =>
    service.start(ownerId, {
      objective:
        "Software fixture only: verify recursive evolution orchestration",
      mode,
      budget: {
        maxGenerations: 2,
        candidatesPerGeneration: 1,
        maxModelRequests: 2000,
        maxTokens: 2000000,
        maxToolCalls: 10000,
        maxWallTimeMinutes: 120,
        maxRevisions: 1,
      },
    });
  return {
    repo,
    store,
    ownerId,
    service,
    calls,
    advance,
    start,
    disableExecution: () => {
      execute = false;
    },
  };
}
afterEach(() => vi.useRealTimers());
describe("durable evolution control", () => {
  it("inherits task and meta revisions across generations, validates both, and separates approval from activation", async () => {
    const { store, ownerId, service, calls, advance, start } = await fixture();
    let { run } = await start();
    for (let i = 0; i < 10 && run.status !== "awaiting_review"; i++) {
      await advance(run.id);
      run = (await service.get(ownerId, run.id)).run;
      if (run.status === "paused") throw new Error(run.error ?? "Paused");
    }
    expect(run.status).toBe("awaiting_review");
    expect(run.candidates).toHaveLength(2);
    expect(calls[1]?.parent.id).toBe(run.candidates[0]?.revisionId);
    expect(calls[1]?.meta.id).toBe(run.candidates[0]?.revisionId);
    expect(run.confirmation).toBeNull();
    expect(run.phase).toBe("confirmation");
    await service.control(ownerId, run.id, "confirm");
    for (let i = 0; i < 5; i++) {
      await advance(run.id);
      run = (await service.get(ownerId, run.id)).run;
      if (run.status === "awaiting_review") break;
    }
    expect(run.confirmation?.evaluation?.eligible).toBe(true);
    expect(run.metaEvaluation?.evaluation?.eligible).toBe(true);
    expect((await store.activeRevision(ownerId))?.id).toBe(
      run.baselineRevisionId,
    );
    const revision = (await store.getRevision(
      ownerId,
      run.incumbentRevisionId,
    ))!;
    const auditedTaskId = run.confirmation!.pairs[0]!.candidateTaskId;
    const frozenOutline = (
      await store.repo.listEntities<{
        id: string;
        taskId: string;
        title: string;
      }>(auditedTaskId, "report_outlines")
    )[0]!;
    await store.repo.saveEntity("report_outlines", {
      ...frozenOutline,
      title: "Changed after confirmation",
    });
    await expect(
      service.approve(ownerId, revision.id, {
        runId: run.id,
        contentHash: revision.contentHash,
      }),
    ).rejects.toThrow("研究材料已经改变");
    await store.repo.saveEntity("report_outlines", frozenOutline);
    await service.approve(ownerId, revision.id, {
      runId: run.id,
      contentHash: revision.contentHash,
    });
    expect((await store.activeRevision(ownerId))?.id).toBe(
      run.baselineRevisionId,
    );
    await service.activate(ownerId, revision.id, revision.contentHash);
    expect((await store.activeRevision(ownerId))?.id).toBe(revision.id);
    // The complete two-generation fixture also evaluates 96 research records.
  }, 15000);
  it("recovers existing prepared pairs without creating duplicate research tasks", async () => {
    const { repo, ownerId, service, advance, start, disableExecution } =
      await fixture();
    disableExecution();
    const { run } = await start();
    await advance(run.id);
    const count = repo.tasks.size;
    await advance(run.id);
    expect(count).toBe(24);
    expect(repo.tasks.size).toBe(count);
    const pairs = (await service.get(ownerId, run.id)).run.candidates[0]!.pairs;
    const firstBudget = await repo.getSetting<{ budget: unknown }>(
      "evaluation-task:" + pairs[0]!.baselineTaskId,
    );
    const lastBudget = await repo.getSetting<{ budget: unknown }>(
      "evaluation-task:" + pairs.at(-1)!.candidateTaskId,
    );
    expect(firstBudget?.budget).toEqual(lastBudget?.budget);
    expect(firstBudget?.budget).toMatchObject({
      maxTokens: Math.floor(2000000 / 96),
      maxToolCalls: Math.floor(10000 / 96),
    });

    expect((await service.get(ownerId, run.id)).run.phase).toBe("development");
  });
  it("rejects cross-account access and persists a pause without accepting an unmeasured candidate", async () => {
    const { ownerId, service, advance, start, disableExecution, store } =
      await fixture();
    disableExecution();
    const { run } = await start();
    await advance(run.id);
    await expect(service.get(randomUUID(), run.id)).rejects.toThrow("不存在");
    const blockedStep = vi
      .spyOn(store, "withRunLock")
      .mockRejectedValue(new Error("Another process owns the proposal step"));
    await service.control(ownerId, run.id, "pause");
    expect(blockedStep).not.toHaveBeenCalled();
    blockedStep.mockRestore();
    await advance(run.id);
    expect((await service.get(ownerId, run.id)).run.status).toBe("paused");
    await expect(
      service.approve(ownerId, run.incumbentRevisionId, {
        runId: run.id,
        contentHash: "0".repeat(64),
      }),
    ).rejects.toThrow("等待人工审核");
  });
  it("uses frozen memory without invoking the code improver and requires explicit confirmation", async () => {
    const { ownerId, service, calls, advance, start, store } = await fixture();
    let { run } = await start("memory_only");
    await expect(service.control(ownerId, run.id, "confirm")).rejects.toThrow(
      "完成开发搜索",
    );
    for (let i = 0; i < 8 && run.status !== "awaiting_review"; i++) {
      await advance(run.id);
      run = (await service.get(ownerId, run.id)).run;
    }
    expect(calls).toHaveLength(0);
    expect(run.phase).toBe("confirmation");
    const baseline = (await store.getRevision(
      ownerId,
      run.baselineRevisionId,
    ))!;
    const candidate = (await store.getRevision(
      ownerId,
      run.incumbentRevisionId,
    ))!;
    expect(candidate.artifacts).toEqual(baseline.artifacts);
    expect(candidate.instructions).toContain("历史研究观察");
    await service.control(ownerId, run.id, "cancel");
    expect((await service.get(ownerId, run.id)).run.status).toBe("cancelled");
  });
  it("authenticates control before aborting an active episode", async () => {
    const { service, start } = await fixture();
    const { run } = await start();
    const controller = new AbortController();
    (service as unknown as { active: Map<string, AbortController> }).active.set(
      run.id,
      controller,
    );
    await expect(
      service.control(randomUUID(), run.id, "cancel"),
    ).rejects.toThrow("不存在");
    expect(controller.signal.aborted).toBe(false);
  });
});
