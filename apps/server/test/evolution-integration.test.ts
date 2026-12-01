import { randomUUID } from "node:crypto";
import type { AgentRevision, EvolutionRun } from "@consensus/contracts";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { config } from "../src/config.js";
import { Repository } from "../src/db/repository.js";
import {
  EvolutionRepository,
  revisionHash,
} from "../src/evolution/repository.js";

const databaseName = "consensus_rsi_test";
const url = new URL(config.DATABASE_URL);
url.pathname = "/" + databaseName;
const adminUrl = new URL(config.DATABASE_URL);
adminUrl.pathname = "/postgres";
let repo: Repository, store: EvolutionRepository, owner: string, other: string;
async function user() {
  const id = randomUUID();
  await repo.pool.query(
    "INSERT INTO app_users(id,password_salt,password_hash) VALUES($1,'test-salt','test-hash')",
    [id],
  );
  return id;
}
function revision(
  ownerId = owner,
  parentId: string | null = null,
): AgentRevision {
  const content = {
    instructions: "软件行为测试数据，不代表真实研究结果。",
    upstreamCommit: "59a68f672dfb92c74aeb7e61535d776fb36e172d",
    artifacts: [
      { path: "task_agent.py", content: "class TaskAgent: pass\n" },
      { path: "meta_agent.py", content: "class MetaAgent: pass\n" },
    ],
  };
  return {
    id: randomUUID(),
    ownerId,
    parentId,
    name: "软件验证版本",
    rationale: "检查版本与账户隔离",
    ...content,
    contentHash: revisionHash(content),
    status: parentId ? "candidate" : "baseline",
    createdAt: new Date().toISOString(),
    sourceRunId: null,
    generation: 0,
    approval: null,
  };
}
function run(baseline: AgentRevision): EvolutionRun {
  const now = new Date().toISOString(),
    binding = {
      selection: {
        mode: "explicit" as const,
        source: "custom" as const,
        providerId: "test-provider",
        modelId: "test-model",
      },
      providerId: "test-provider",
      modelId: "test-model",
      configurationHash: "a".repeat(64),
    };
  return {
    id: randomUUID(),
    ownerId: owner,
    version: 0,
    objective: "验证演化程序的状态持久性",
    mode: "recursive",
    status: "running",
    phase: "propose",
    baselineRevisionId: baseline.id,
    incumbentRevisionId: baseline.id,
    models: { research: binding, improver: binding, reviewer: binding },
    tasksetVersion: "software-test-v1",
    tasksetHash: "b".repeat(64),
    evaluatorVersion: "software-test-v1",
    budget: {
      maxGenerations: 2,
      candidatesPerGeneration: 1,
      maxModelRequests: 3,
      maxTokens: 1000,
      maxToolCalls: 10,
      maxWallTimeMinutes: 10,
      maxRevisions: 3,
    },
    usage: { modelRequests: 0, tokens: 0, toolCalls: 0, elapsedMs: 0 },
    generation: 0,
    candidates: [],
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
}
beforeAll(async () => {
  const admin = new Pool({ connectionString: adminUrl.href });
  if (
    !(
      await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [
        databaseName,
      ])
    ).rowCount
  )
    await admin.query("CREATE DATABASE " + databaseName);
  await admin.end();
  repo = new Repository(url.href);
  await repo.initialize();
  store = new EvolutionRepository(repo);
}, 30000);
beforeEach(async () => {
  const database = await repo.pool.query("SELECT current_database() AS name");
  if (database.rows[0]?.name !== databaseName)
    throw new Error(
      "Refusing to modify a database other than consensus_rsi_test",
    );
  await repo.pool.query(
    "TRUNCATE evolution_usage_receipts,evolution_confirmations,improvement_experiences,evolution_runs,evolution_active_revisions,agent_revisions,research_tasks,app_users CASCADE",
  );
  owner = await user();
  other = await user();
});
afterAll(async () => {
  await repo?.close();
});
describe("real PostgreSQL evolution persistence", () => {
  it("applies the additive migration twice and keeps experimental baselines out of production", async () => {
    await repo.initialize();
    const baseline = await store.ensureBaseline(owner);
    expect(baseline.status).toBe("baseline");
    expect(await store.activeRevision(owner)).toBeNull();
    const task = await repo.createTask(
      { question: "新的研究任务应继续使用原生产Agent", language: "zh" },
      {},
      owner,
    );
    expect(task.agentRevisionId).toBeUndefined();
    expect(task.strategyVersion).toBe("baseline-v1");
  });
  it("isolates owners and refuses mutated saved artifacts", async () => {
    const baseline = await store.saveRevision(revision());
    expect(await store.getRevision(other, baseline.id)).toBeNull();
    expect(await store.listRevisions(other)).toEqual([]);
    await expect(
      store.saveRevision({ ...baseline, ownerId: other }),
    ).rejects.toThrow("占用");
    await expect(
      store.activate(other, baseline.id, baseline.contentHash),
    ).rejects.toThrow("不存在");
    const changed = { ...baseline, instructions: "篡改已经保存的版本内容" };
    changed.contentHash = revisionHash(changed);
    await expect(store.saveRevision(changed)).rejects.toThrow("不能覆盖");
  });
  it("requires approval, pins new tasks, preserves old tasks, and rolls back to the original SDK", async () => {
    const baseline = await store.saveRevision(revision());
    const old = await repo.createTask(
      { question: "启用之前已经创建的研究任务", language: "zh" },
      {},
      owner,
    );
    const candidate = await store.saveRevision(revision(owner, baseline.id));
    await expect(
      store.activate(owner, candidate.id, candidate.contentHash),
    ).rejects.toThrow("人工审核");
    candidate.status = "approved";
    candidate.approval = {
      approvedBy: owner,
      approvedAt: new Date().toISOString(),
      contentHash: candidate.contentHash,
      runId: randomUUID(),
    };
    await store.saveRevision(candidate);
    await store.activate(
      owner,
      candidate.id,
      candidate.contentHash,
      baseline.id,
    );
    const created = await repo.createTask(
      { question: "启用之后创建的研究任务使用固定新版本", language: "zh" },
      {},
      owner,
    );
    expect(created.agentRevisionId).toBe(candidate.id);
    expect((await repo.getTask(old.id))?.agentRevisionId).toBeUndefined();
    await store.activate(owner, baseline.id, baseline.contentHash);
    expect(await store.activeRevision(owner)).toBeNull();
    expect((await store.getRevision(owner, candidate.id))?.status).toBe(
      "retired",
    );
    await store.activate(owner, candidate.id, candidate.contentHash);
    expect((await store.activeRevision(owner))?.status).toBe("approved");
    expect((await repo.getTask(created.id))?.agentRevisionId).toBe(
      candidate.id,
    );
  });
  it("atomically rejects an outdated production parent", async () => {
    const baseline = await store.saveRevision(revision());
    const first = revision(owner, baseline.id),
      second = revision(owner, baseline.id);
    for (const candidate of [first, second]) {
      candidate.status = "approved";
      candidate.approval = {
        approvedBy: owner,
        approvedAt: new Date().toISOString(),
        contentHash: candidate.contentHash,
        runId: randomUUID(),
      };
      await store.saveRevision(candidate);
    }
    await store.activate(owner, first.id, first.contentHash, baseline.id);
    await expect(
      store.activate(owner, second.id, second.contentHash, baseline.id),
    ).rejects.toThrow("生产版本");
  });
  it("enforces concurrent request budgets and deduplicates settlements across connections", async () => {
    const baseline = await store.saveRevision(revision()),
      episode = await store.saveRun(run(baseline));
    const secondRepo = new Repository(url.href),
      secondStore = new EvolutionRepository(secondRepo);
    try {
      const outcomes = await Promise.allSettled(
        Array.from({ length: 8 }, (_, i) =>
          (i % 2 ? store : secondStore).consumeUsage(
            owner,
            episode.id,
            "request-" + i,
            { modelRequests: 1 },
          ),
        ),
      );
      expect(
        outcomes.filter((result) => result.status === "fulfilled"),
      ).toHaveLength(3);
      await Promise.all([
        store.recordUsage(owner, episode.id, "settlement", { tokens: 120 }),
        secondStore.recordUsage(owner, episode.id, "settlement", {
          tokens: 120,
        }),
      ]);
      expect((await store.getRun(owner, episode.id))?.usage).toMatchObject({
        modelRequests: 3,
        tokens: 120,
      });
      episode.phase = "development";
      await store.saveRun(episode);
      expect((await secondStore.getRun(owner, episode.id))?.usage.tokens).toBe(
        120,
      );
    } finally {
      await secondRepo.close();
    }
  });
  it("records cumulative execution time once and preserves resource pauses against stale saves", async () => {
    const baseline = await store.saveRevision(revision()),
      episode = await store.saveRun(run(baseline));
    await store.recordElapsed(owner, episode.id, "research-task", 50);
    await store.recordElapsed(owner, episode.id, "research-task", 50);
    await store.recordElapsed(owner, episode.id, "research-task", 80);
    expect(await store.elapsed(owner, episode.id, "research-task")).toBe(80);
    expect(await store.elapsed(other, episode.id, "research-task")).toBe(0);
    expect((await store.getRun(owner, episode.id))?.usage.elapsedMs).toBe(80);
    await store.recordUsage(owner, episode.id, "overrun", { tokens: 1001 });
    await store.saveRun(episode);
    expect((await store.getRun(owner, episode.id))?.status).toBe("paused");
    await expect(
      store.consumeUsage(owner, episode.id, "fraction", { tokens: 0.5 }),
    ).rejects.toThrow("整数");
  });
  it("retrieves frozen experience IDs independently of the recent-history window and other accounts", async () => {
    const experience = {
      id: randomUUID(),
      ownerId: owner,
      taskId: null,
      runId: null,
      revisionId: null,
      kind: "research" as const,
      problem: "Software fixture",
      evidence: [],
      hypothesis: "Fixture",
      observed: "Fixture",
      verdict: "unverified" as const,
      modelContext: "fixture",
      fingerprint: "c".repeat(64),
      createdAt: new Date().toISOString(),
    };
    await store.appendExperience(experience);
    await store.appendExperience({
      ...experience,
      id: randomUUID(),
      ownerId: other,
    });
    expect(
      (await store.listExperiences(owner, [experience.id])).map(
        (item) => item.id,
      ),
    ).toEqual([experience.id]);
    expect(await store.listExperiences(other, [experience.id])).toEqual([]);
    expect(await store.listExperiences(owner, [])).toEqual([]);
  });
  it("preserves paused budgets and consumes confirmation data once per account", async () => {
    const baseline = await store.saveRevision(revision()),
      episode = await store.saveRun(run(baseline));
    episode.status = "paused";
    await store.saveRun(episode);
    await expect(
      store.consumeUsage(owner, episode.id, "paused-request", {
        modelRequests: 1,
      }),
    ).rejects.toThrow("不允许");
    await store.recordUsage(owner, episode.id, "late-result", { tokens: 50 });
    expect((await store.getRun(owner, episode.id))?.status).toBe("paused");
    await store.reserveConfirmation(owner, "test-v1", episode.id);
    await store.reserveConfirmation(owner, "test-v1", episode.id);
    const next = await store.saveRun(run(baseline));
    await expect(
      store.reserveConfirmation(owner, "test-v1", next.id),
    ).rejects.toThrow("已用于");
  });
});
