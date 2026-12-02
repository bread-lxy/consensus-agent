import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import {
  AgentRevision,
  EvolutionRun,
  type EvolutionUsage,
  ImprovementExperience,
} from "@consensus/contracts";
import type { Repository } from "../db/repository.js";

const fail = (message: string, statusCode = 409) =>
  Object.assign(new Error(message), { statusCode });
export function revisionHash(
  value: Pick<AgentRevision, "instructions" | "artifacts" | "upstreamCommit">,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        upstreamCommit: value.upstreamCommit,
        instructions: value.instructions,
        artifacts: [...value.artifacts].sort((a, b) =>
          a.path.localeCompare(b.path),
        ),
      }),
    )
    .digest("hex");
}
export class EvolutionRepository {
  constructor(readonly repo: Repository) {}
  withRunLock<T>(id: string, work: () => Promise<T>): Promise<T> {
    return this.repo.withLock("evolution-step:" + id, work);
  }
  async ensureBaseline(ownerId: string): Promise<AgentRevision> {
    return this.repo.withLock("evolution-baseline:" + ownerId, async () => {
      const existing = (await this.listRevisions(ownerId)).find(
        (item) => item.parentId === null && item.status === "baseline",
      );
      if (existing) return existing;
      const packaged = new URL("./hyperagents/", import.meta.url);
      const root = existsSync(new URL("upstream.json", packaged))
        ? packaged
        : new URL("../../../../experiments/hyperagents/", import.meta.url);
      const manifest = JSON.parse(
        await readFile(new URL("upstream.json", root), "utf8"),
      ) as { commit: string };
      const artifacts = await Promise.all(
        ["task_agent.py", "meta_agent.py"].map(async (path) => ({
          path,
          content: await readFile(new URL("seed/" + path, root), "utf8"),
        })),
      );
      const initial = {
        instructions:
          "优先原始披露与独立来源。按命题采样并冻结共识，再开展反证调查。区分事实、推断与预测，证据不足时保留判断。",
        artifacts,
        upstreamCommit: manifest.commit,
      };
      const revision = AgentRevision.parse({
        id: randomUUID(),
        ownerId,
        parentId: null,
        name: "研究 Agent 基线",
        rationale: "从固定官方 HyperAgents 基座适配，尚无演化效果结论。",
        ...initial,
        contentHash: revisionHash(initial),
        status: "baseline",
        createdAt: new Date().toISOString(),
        sourceRunId: null,
        generation: 0,
        approval: null,
      });
      await this.saveRevision(revision);

      return revision;
    });
  }
  async getRevision(
    ownerId: string,
    id: string,
  ): Promise<AgentRevision | null> {
    const result = await this.repo.pool.query(
      "SELECT payload FROM agent_revisions WHERE id=$1 AND owner_id=$2",
      [id, ownerId],
    );
    return result.rows[0] ? AgentRevision.parse(result.rows[0].payload) : null;
  }
  async listRevisions(ownerId: string): Promise<AgentRevision[]> {
    const result = await this.repo.pool.query(
      "SELECT payload FROM agent_revisions WHERE owner_id=$1 ORDER BY created_at DESC",
      [ownerId],
    );
    return result.rows.map((row) => AgentRevision.parse(row.payload));
  }
  async saveRevision(input: AgentRevision): Promise<AgentRevision> {
    const value = AgentRevision.parse(input);
    if (revisionHash(value) !== value.contentHash)
      throw fail("候选内容指纹不一致");
    return this.repo.withLock("agent-revision:" + value.id, async () => {
      const existing = await this.getRevision(value.ownerId, value.id);
      if (
        existing &&
        (existing.contentHash !== value.contentHash ||
          existing.parentId !== value.parentId ||
          existing.sourceRunId !== value.sourceRunId)
      )
        throw fail("已保存版本的内容不能覆盖");
      if (
        value.parentId &&
        !(await this.getRevision(value.ownerId, value.parentId))
      )
        throw fail("父版本不存在", 404);
      const written = await this.repo.pool.query(
        "INSERT INTO agent_revisions(id,owner_id,payload,created_at) VALUES($1,$2,$3,$4) ON CONFLICT(id) DO UPDATE SET payload=EXCLUDED.payload WHERE agent_revisions.owner_id=EXCLUDED.owner_id",
        [value.id, value.ownerId, JSON.stringify(value), value.createdAt],
      );
      if (!written.rowCount) throw fail("Agent 版本标识已被占用");
      return value;
    });
  }
  async activeRevision(ownerId: string): Promise<AgentRevision | null> {
    const result = await this.repo.pool.query(
      "SELECT r.payload FROM evolution_active_revisions a JOIN agent_revisions r ON r.id=a.revision_id AND r.owner_id=a.owner_id WHERE a.owner_id=$1",
      [ownerId],
    );
    return result.rows[0] ? AgentRevision.parse(result.rows[0].payload) : null;
  }
  async activate(
    ownerId: string,
    id: string,
    hash: string,
    expectedCurrentId?: string,
  ): Promise<AgentRevision> {
    return this.repo.withLock("evolution-active:" + ownerId, async () => {
      const client = await this.repo.pool.connect();
      try {
        await client.query("BEGIN");
        const result = await client.query(
          "SELECT payload FROM agent_revisions WHERE id=$1 AND owner_id=$2 FOR UPDATE",
          [id, ownerId],
        );
        if (!result.rows[0]) throw fail("Agent 版本不存在", 404);
        const value = AgentRevision.parse(result.rows[0].payload);
        const current = await client.query(
          "SELECT revision_id FROM evolution_active_revisions WHERE owner_id=$1 FOR UPDATE",
          [ownerId],
        );
        const actual = current.rows[0]?.revision_id as string | undefined;
        if (expectedCurrentId !== undefined) {
          if (actual !== id && actual !== expectedCurrentId) {
            const baseline = actual
              ? null
              : await this.getRevision(ownerId, expectedCurrentId);
            if (!baseline || baseline.status !== "baseline")
              throw fail("当前生产版本已变化，请重新评估或明确选择恢复旧版本");
          }
        }
        if (value.contentHash !== hash || revisionHash(value) !== hash)
          throw fail("版本已发生变化，请重新核查");
        if (
          value.status !== "baseline" &&
          (!value.approval ||
            value.approval.contentHash !== hash ||
            !["approved", "retired"].includes(value.status))
        )
          throw fail("此版本尚未通过人工审核");
        // Keep the previous approval and mark only previously activated releases as retired.
        if (actual && actual !== id) {
          await client.query(
            "UPDATE agent_revisions SET payload=jsonb_set(payload,'{status}','\"retired\"'::jsonb) WHERE id=$1 AND owner_id=$2",
            [actual, ownerId],
          );
        }
        if (value.status === "baseline") {
          await client.query(
            "DELETE FROM evolution_active_revisions WHERE owner_id=$1",
            [ownerId],
          );
          await client.query("COMMIT");
          return value;
        }
        value.status = "approved";
        await client.query(
          "UPDATE agent_revisions SET payload=$1 WHERE id=$2 AND owner_id=$3",
          [JSON.stringify(value), id, ownerId],
        );
        await client.query(
          "INSERT INTO evolution_active_revisions(owner_id,revision_id) VALUES($1,$2) ON CONFLICT(owner_id) DO UPDATE SET revision_id=EXCLUDED.revision_id,updated_at=now()",
          [ownerId, id],
        );
        await client.query("COMMIT");
        return value;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    });
  }
  async getRun(ownerId: string, id: string): Promise<EvolutionRun | null> {
    const result = await this.repo.pool.query(
      "SELECT payload FROM evolution_runs WHERE id=$1 AND owner_id=$2",
      [id, ownerId],
    );
    return result.rows[0] ? EvolutionRun.parse(result.rows[0].payload) : null;
  }
  async listRuns(ownerId?: string): Promise<EvolutionRun[]> {
    const result = ownerId
      ? await this.repo.pool.query(
          "SELECT payload FROM evolution_runs WHERE owner_id=$1 ORDER BY created_at DESC",
          [ownerId],
        )
      : await this.repo.pool.query(
          "SELECT payload FROM evolution_runs WHERE status IN ('queued','running','waiting_provider') ORDER BY created_at",
        );
    return result.rows.map((row) => EvolutionRun.parse(row.payload));
  }
  async saveRun(input: EvolutionRun): Promise<EvolutionRun> {
    const value = EvolutionRun.parse(input);
    return this.repo.withLock("evolution-write:" + value.id, async () => {
      const old = await this.getRun(value.ownerId, value.id);
      if (old) {
        for (const key of [
          "models",
          "budget",
          "baselineRevisionId",
          "tasksetVersion",
          "tasksetHash",
          "evaluatorVersion",
          "mode",
        ] as const)
          if (JSON.stringify(old[key]) !== JSON.stringify(value[key]))
            throw fail("已启动实验的固定条件不能修改：" + key);
        if (
          old.version > value.version &&
          [
            "paused",
            "waiting_provider",
            "cancelled",
            "failed",
            "completed",
          ].includes(old.status)
        ) {
          value.status = old.status;
          value.pauseReason = old.pauseReason;
          value.error = old.error;
          value.completedAt = old.completedAt;
          if (["cancelled", "failed", "completed"].includes(old.status))
            value.phase = old.phase;
        }
        value.usage = {
          modelRequests: Math.max(
            old.usage.modelRequests,
            value.usage.modelRequests,
          ),
          tokens: Math.max(old.usage.tokens, value.usage.tokens),
          toolCalls: Math.max(old.usage.toolCalls, value.usage.toolCalls),
          elapsedMs: Math.max(old.usage.elapsedMs, value.usage.elapsedMs),
        };
        value.version = old.version + 1;
      }
      value.updatedAt = new Date().toISOString();
      const written = await this.repo.pool.query(
        "INSERT INTO evolution_runs(id,owner_id,status,payload,created_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT(id) DO UPDATE SET status=EXCLUDED.status,payload=EXCLUDED.payload WHERE evolution_runs.owner_id=EXCLUDED.owner_id",
        [
          value.id,
          value.ownerId,
          value.status,
          JSON.stringify(value),
          value.createdAt,
        ],
      );
      if (!written.rowCount) throw fail("演化实验标识已被占用");
      return value;
    });
  }
  async appendExperience(
    input: ImprovementExperience,
  ): Promise<ImprovementExperience> {
    const value = ImprovementExperience.parse(input);
    const result = await this.repo.pool.query(
      "INSERT INTO improvement_experiences(id,owner_id,task_id,fingerprint,payload,created_at) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(owner_id,fingerprint) DO UPDATE SET fingerprint=EXCLUDED.fingerprint RETURNING payload",
      [
        value.id,
        value.ownerId,
        value.taskId,
        value.fingerprint,
        JSON.stringify(value),
        value.createdAt,
      ],
    );
    return ImprovementExperience.parse(result.rows[0].payload);
  }
  async listExperiences(
    ownerId: string,
    ids?: string[],
  ): Promise<ImprovementExperience[]> {
    const result = await this.repo.pool.query(
      ids
        ? "SELECT payload FROM improvement_experiences WHERE owner_id=$1 AND id=ANY($2::uuid[]) ORDER BY created_at DESC"
        : "SELECT payload FROM improvement_experiences WHERE owner_id=$1 ORDER BY created_at DESC LIMIT 500",
      ids ? [ownerId, ids] : [ownerId],
    );
    return result.rows.map((row) => ImprovementExperience.parse(row.payload));
  }
  async reserveConfirmation(
    ownerId: string,
    tasksetVersion: string,
    runId: string,
  ): Promise<void> {
    const result = await this.repo.pool.query(
      "INSERT INTO evolution_confirmations(owner_id,taskset_version,run_id) VALUES($1,$2,$3) ON CONFLICT(owner_id,taskset_version) DO NOTHING RETURNING run_id",
      [ownerId, tasksetVersion, runId],
    );
    if (!result.rowCount) {
      const prior = await this.repo.pool.query(
        "SELECT run_id FROM evolution_confirmations WHERE owner_id=$1 AND taskset_version=$2",
        [ownerId, tasksetVersion],
      );
      if (prior.rows[0]?.run_id !== runId)
        throw fail("此确认任务集已用于其他实验，不能重复选择候选");
    }
  }
  async elapsed(
    ownerId: string,
    runId: string,
    sourceId: string,
  ): Promise<number> {
    const result = await this.repo.pool.query(
      "SELECT c.elapsed_ms FROM evolution_execution_clocks c JOIN evolution_runs r ON r.id=c.run_id WHERE c.run_id=$1 AND c.source_id=$2 AND r.owner_id=$3",
      [runId, sourceId, ownerId],
    );
    return Number(result.rows[0]?.elapsed_ms ?? 0);
  }
  async recordElapsed(
    ownerId: string,
    runId: string,
    sourceId: string,
    totalElapsedMs: number,
  ): Promise<void> {
    if (!Number.isSafeInteger(totalElapsedMs) || totalElapsedMs < 0)
      throw fail("执行时间必须为非负整数", 400);
    await this.addUsage(
      ownerId,
      runId,
      "elapsed:" + sourceId + ":" + totalElapsedMs,
      {},
      false,
      { sourceId, totalElapsedMs },
    );
  }
  async consumeUsage(
    ownerId: string,
    runId: string,
    requestId: string,
    delta: Partial<EvolutionUsage>,
  ): Promise<void> {
    await this.addUsage(ownerId, runId, requestId, delta, true);
  }
  async recordUsage(
    ownerId: string,
    runId: string,
    requestId: string,
    delta: Partial<EvolutionUsage>,
  ): Promise<void> {
    await this.addUsage(ownerId, runId, requestId, delta, false);
  }
  private async addUsage(
    ownerId: string,
    runId: string,
    requestId: string,
    delta: Partial<EvolutionUsage>,
    admit: boolean,
    elapsed?: { sourceId: string; totalElapsedMs: number },
  ) {
    for (const value of Object.values(delta))
      if (!Number.isSafeInteger(value) || value < 0)
        throw fail("用量必须为非负整数", 400);
    return this.repo.withLock("evolution-write:" + runId, async () => {
      const client = await this.repo.pool.connect();
      try {
        await client.query("BEGIN");
        const rows = await client.query(
          "SELECT payload FROM evolution_runs WHERE id=$1 AND owner_id=$2 FOR UPDATE",
          [runId, ownerId],
        );
        if (!rows.rows[0]) throw fail("演化实验不存在", 404);
        const run = EvolutionRun.parse(rows.rows[0].payload);
        const receipt = await client.query(
          "INSERT INTO evolution_usage_receipts(run_id,request_id) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING request_id",
          [runId, requestId],
        );
        if (!receipt.rowCount) {
          await client.query("COMMIT");
          return;
        }
        if (admit && !["running", "queued"].includes(run.status))
          throw fail("实验当前不允许启动新调用");
        if (
          admit &&
          (run.usage.tokens >= run.budget.maxTokens ||
            run.usage.elapsedMs >= run.budget.maxWallTimeMinutes * 60000)
        )
          throw fail("演化实验已达到资源上限");
        if (elapsed) {
          const clock = await client.query(
            "SELECT elapsed_ms FROM evolution_execution_clocks WHERE run_id=$1 AND source_id=$2 FOR UPDATE",
            [runId, elapsed.sourceId],
          );
          const previous = Number(clock.rows[0]?.elapsed_ms ?? 0);
          delta = {
            ...delta,
            elapsedMs: Math.max(0, elapsed.totalElapsedMs - previous),
          };
          await client.query(
            "INSERT INTO evolution_execution_clocks(run_id,source_id,elapsed_ms) VALUES($1,$2,$3) ON CONFLICT(run_id,source_id) DO UPDATE SET elapsed_ms=GREATEST(evolution_execution_clocks.elapsed_ms,EXCLUDED.elapsed_ms)",
            [runId, elapsed.sourceId, elapsed.totalElapsedMs],
          );
        }
        const usage = { ...run.usage };
        for (const key of [
          "modelRequests",
          "tokens",
          "toolCalls",
          "elapsedMs",
        ] as const)
          usage[key] += delta[key] ?? 0;
        const exceeded =
          usage.modelRequests > run.budget.maxModelRequests ||
          usage.tokens > run.budget.maxTokens ||
          usage.toolCalls > run.budget.maxToolCalls ||
          usage.elapsedMs > run.budget.maxWallTimeMinutes * 60000;
        if (admit && exceeded) throw fail("演化实验已达到资源上限");
        run.usage = usage;
        run.version++;
        run.updatedAt = new Date().toISOString();
        if (exceeded) {
          run.status = "paused";
          run.pauseReason = "实际消耗达到实验资源上限";
        }
        await client.query(
          "UPDATE evolution_runs SET payload=$1,status=$2 WHERE id=$3",
          [JSON.stringify(run), run.status, runId],
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    });
  }
}
