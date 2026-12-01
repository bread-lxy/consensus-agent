import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type {
  EntityKind,
  ModelAdapter,
  ModelProfile,
  ModelVerification,
  ResearchBundle,
  ResearchEvent,
  ResearchInput,
  ResearchRepository,
  ResearchTask,
  StrategyVersion,
} from "@consensus/contracts";
import { and, asc, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool, type PoolClient } from "pg";
import * as schema from "./schema.js";

export interface ModelProviderRecord {
  id: string;
  ownerId: string;
  name: string;
  protocol: string;
  baseUrl: string;
  fullUrl: boolean;
  modelId: string;
  displayName: string;
  encryptedApiKey: string;
  configuration?: {
    adapter?: ModelAdapter;
    profile?: ModelProfile;
    verification?: ModelVerification;
  };
  enabled: boolean;
  status: string;
  capabilities: {
    streaming: boolean;
    toolCalling: boolean;
    longContext: boolean;
    vision: boolean;
    reasoning: boolean;
  };
  verifiedAt: Date | null;
  lastError: string | null;
  createdAt?: Date;
  updatedAt?: Date;
}

export class Repository implements ResearchRepository {
  readonly pool: Pool;
  readonly db;
  readonly bus: EventEmitter;
  private pendingEvents: ResearchEvent[] | undefined;
  constructor(
    connection: string | Pool,
    client?: PoolClient,
    bus?: EventEmitter,
    private readonly transactionTaskId?: string,
  ) {
    this.pool =
      typeof connection === "string"
        ? new Pool({
            connectionString: connection,
            max: 16,
            connectionTimeoutMillis: 10000,
            statement_timeout: 30000,
          })
        : connection;
    this.db = drizzle(client ?? this.pool, { schema });
    this.bus = bus ?? new EventEmitter();
    this.bus.setMaxListeners(100);
    if (client) this.pendingEvents = [];
  }
  async withTaskTransaction<T>(
    taskId: string,
    work: (repository: ResearchRepository) => Promise<T>,
  ): Promise<T> {
    if (this.transactionTaskId === taskId) return work(this);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
        [taskId],
      );
      const scoped = new Repository(this.pool, client, this.bus, taskId);
      const result = await work(scoped);
      await client.query("COMMIT");
      for (const event of scoped.pendingEvents ?? [])
        this.bus.emit(event.taskId, event);
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  async withLock<T>(key: string, work: () => Promise<T>): Promise<T> {
    const deadline = Date.now() + 30000;
    for (;;) {
      const client = await this.pool.connect();
      let discard = false;
      try {
        let acquired: boolean;
        try {
          const result = await client.query<{ acquired: boolean }>(
            "SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS acquired",
            [key],
          );
          acquired = result.rows[0]?.acquired === true;
        } catch (error) {
          discard = true;
          throw error;
        }
        if (acquired) {
          try {
            return await work();
          } finally {
            try {
              await client.query(
                "SELECT pg_advisory_unlock(hashtextextended($1,0))",
                [key],
              );
            } catch {
              // Closing this connection releases its advisory locks without hiding a work error.
              discard = true;
            }
          }
        }
      } finally {
        client.release(discard);
      }
      // Waiting contenders release their connections so the owner can query through the pool.
      if (Date.now() >= deadline)
        throw Object.assign(new Error("其他操作正在处理此资源，请稍后重试"), {
          statusCode: 409,
        });
      await delay(25);
    }
  }
  async initialize() {
    await this.withLock("database-migrations", () =>
      migrate(this.db, {
        migrationsFolder: fileURLToPath(
          new URL("./migrations/", import.meta.url),
        ),
      }),
    );
    const initial: StrategyVersion = {
      id: "baseline-v1",
      name: "证据驱动研究",
      instructions:
        "优先原始披露与独立来源。冻结共识采样后再开展定向反证调查。将事实、推断、预测分开；无法验证的判断明确保留。",
      status: "active",
      createdAt: new Date().toISOString(),
      parentId: null,
      rationale: "初始可复现策略",
      evaluation: null,
    };
    await this.db
      .insert(schema.strategies)
      .values({ id: initial.id, payload: initial })
      .onConflictDoNothing();
  }
  async close() {
    await this.pool.end();
  }
  async createTask(
    input: ResearchInput,
    initial: Partial<
      Pick<
        ResearchTask,
        | "status"
        | "phase"
        | "model"
        | "strategyVersion"
        | "interactionMode"
        | "researchVersion"
        | "agentRevisionId"
        | "parentTaskId"
      >
    > = {},
    ownerId: string | null = null,
  ) {
    const now = new Date().toISOString();
    // Global legacy strategies may contain private research; only the checked-in
    // baseline is shared. New production versions are selected per account.
    const active = await this.getStrategy("baseline-v1");
    const current = ownerId
      ? await this.pool.query(
          "SELECT r.payload FROM evolution_active_revisions a JOIN agent_revisions r ON r.id=a.revision_id AND r.owner_id=a.owner_id WHERE a.owner_id=$1",
          [ownerId],
        )
      : null;
    const agentRevision = current?.rows[0]?.payload as
      | { id: string; instructions: string }
      | undefined;
    if (agentRevision)
      await this.saveStrategy({
        id: agentRevision.id,
        name: "已审核 Agent 版本",
        instructions: agentRevision.instructions,
        status: "candidate",
        createdAt: now,
        parentId: null,
        rationale: "账户已审核版本",
        evaluation: null,
      });
    const task: ResearchTask = {
      id: randomUUID(),
      ownerId,
      title:
        input.title?.trim() ||
        (input.language === "en" ? "Untitled research" : "未命名研究"),
      titleSource: input.title?.trim() ? "manual" : "automatic",
      titleStatus: input.title?.trim() ? "ready" : "pending",
      question: input.question,
      status: "queued",
      phase: "等待研究",
      language: input.language,
      asOf: input.asOf || now,
      createdAt: now,
      updatedAt: now,
      model: input.model?.mode === "explicit" ? input.model.modelId : null,
      modelSelection: input.model ?? { mode: "auto" },
      modelProvider:
        input.model?.mode === "explicit" ? input.model.providerId : null,
      threadId: null,
      turnId: null,
      strategyVersion: agentRevision?.id ?? active?.id ?? "baseline-v1",
      ...(agentRevision ? { agentRevisionId: agentRevision.id } : {}),
      revision: 0,
      reportMarkdown: "",
      error: null,
      ...initial,
    };
    await this.db
      .insert(schema.tasks)
      .values({ id: task.id, ownerId, payload: task });
    return task;
  }
  private hydrateTask(row: { payload: ResearchTask; ownerId: string | null }) {
    // Keep ownership in both the indexed column and the JSON contract. The
    // column is used for filtering; the payload keeps old domain consumers
    // working without a second fetch.
    return { ...row.payload, ownerId: row.ownerId };
  }
  async getTask(id: string) {
    const [row] = await this.db
      .select()
      .from(schema.tasks)
      .where(eq(schema.tasks.id, id));
    return row ? this.hydrateTask(row) : null;
  }
  async getTaskForOwner(id: string, ownerId: string) {
    const [row] = await this.db
      .select()
      .from(schema.tasks)
      .where(and(eq(schema.tasks.id, id), eq(schema.tasks.ownerId, ownerId)));
    return row ? this.hydrateTask(row) : null;
  }
  async listTasks(ownerId?: string) {
    const rows = await this.db
      .select()
      .from(schema.tasks)
      .where(ownerId ? eq(schema.tasks.ownerId, ownerId) : undefined)
      .orderBy(desc(schema.tasks.createdAt))
      .limit(100);
    return rows.map((r) => this.hydrateTask(r));
  }
  async listTasksForOwner(ownerId: string) {
    return this.listTasks(ownerId);
  }
  async taskOwnedBy(id: string, ownerId: string) {
    const [row] = await this.db
      .select({ id: schema.tasks.id })
      .from(schema.tasks)
      .where(and(eq(schema.tasks.id, id), eq(schema.tasks.ownerId, ownerId)));
    return Boolean(row);
  }
  async listTasksLegacy() {
    return (
      await this.db
        .select()
        .from(schema.tasks)
        .orderBy(desc(schema.tasks.createdAt))
        .limit(100)
    ).map((r) => this.hydrateTask(r));
  }
  async updateTask(id: string, patch: Partial<ResearchTask>) {
    const { id: _id, createdAt: _created, revision, ...safe } = patch;
    const merged = sql`${schema.tasks.payload} || ${JSON.stringify({ ...safe, updatedAt: new Date().toISOString() })}::jsonb`;
    const payload =
      revision === undefined
        ? merged
        : sql`jsonb_set((${merged}), '{revision}', to_jsonb(COALESCE((${schema.tasks.payload}->>'revision')::integer,0)+1))`;
    const [row] = await this.db
      .update(schema.tasks)
      .set({ payload })
      .where(eq(schema.tasks.id, id))
      .returning();
    if (!row)
      throw Object.assign(new Error("研究任务不存在"), { statusCode: 404 });
    return row.payload;
  }
  async pendingTitles() {
    const rows = await this.db
      .select()
      .from(schema.tasks)
      .where(sql`
      ${schema.tasks.payload}->>'titleSource' IS NULL OR
      ${schema.tasks.payload}->>'titleStatus' = 'pending'`);
    return rows.map((row) => row.payload);
  }
  async updateTitle(
    task: ResearchTask,
    patch: Pick<
      Partial<ResearchTask>,
      "title" | "titleSource" | "titleStatus" | "originalTitle"
    >,
  ) {
    // Compare-and-set protects a manual name chosen while the model is running.
    // Title metadata deliberately leaves revision, timestamps and research state untouched.
    const [row] = await this.db
      .update(schema.tasks)
      .set({
        payload: sql`${schema.tasks.payload} || ${JSON.stringify(patch)}::jsonb`,
      })
      .where(
        and(
          eq(schema.tasks.id, task.id),
          sql`${schema.tasks.payload}->>'title' = ${task.title}`,
          sql`COALESCE(${schema.tasks.payload}->>'titleSource','') = ${task.titleSource ?? ""}`,
          sql`COALESCE(${schema.tasks.payload}->>'titleStatus','') = ${task.titleStatus ?? ""}`,
        ),
      )
      .returning();
    if (row)
      await this.appendEvent(task.id, "research.title", {
        title: row.payload.title,
      });
    return row?.payload ?? null;
  }
  async listEntities<T>(taskId: string, kind: EntityKind): Promise<T[]> {
    return (
      await this.db
        .select()
        .from(schema.entities)
        .where(
          and(
            eq(schema.entities.taskId, taskId),
            eq(schema.entities.kind, kind),
          ),
        )
    ).map((r) => r.payload as T);
  }
  async saveEntity<T extends { id: string; taskId: string }>(
    kind: EntityKind,
    entity: T,
  ): Promise<T> {
    const changed = await this.db
      .insert(schema.entities)
      .values({ id: entity.id, taskId: entity.taskId, kind, payload: entity })
      .onConflictDoUpdate({
        target: schema.entities.id,
        set: { payload: entity },
        setWhere: and(
          eq(schema.entities.taskId, entity.taskId),
          eq(schema.entities.kind, kind),
        ),
      })
      .returning({ id: schema.entities.id });
    if (!changed.length)
      throw Object.assign(new Error("记录标识已经属于其他任务"), {
        statusCode: 409,
      });
    return entity;
  }
  async saveFigureImage(taskId: string, figureId: string, png: Uint8Array) {
    const [figure] = await this.db
      .select({ id: schema.entities.id })
      .from(schema.entities)
      .where(
        and(
          eq(schema.entities.id, figureId),
          eq(schema.entities.taskId, taskId),
          eq(schema.entities.kind, "figures"),
        ),
      );
    if (!figure) throw new Error("图表记录不存在或不属于当前任务");
    // Use this.db so the binary commits with the figure, task revision and tool receipt.
    await this.db.insert(schema.figureImages).values({ taskId, figureId, png });
  }
  async readFigureImage(
    taskId: string,
    figureId: string,
  ): Promise<Uint8Array | null> {
    const [image] = await this.db
      .select({ png: schema.figureImages.png })
      .from(schema.figureImages)
      .where(
        and(
          eq(schema.figureImages.taskId, taskId),
          eq(schema.figureImages.figureId, figureId),
        ),
      );
    return image?.png ?? null;
  }
  async appendEvent(
    taskId: string,
    type: string,
    data: Record<string, unknown>,
  ): Promise<ResearchEvent> {
    const [row] = await this.db
      .insert(schema.events)
      .values({ taskId, type, data })
      .returning();
    if (!row) throw new Error("事件写入失败");
    const event = {
      id: String(row.id),
      taskId,
      type,
      data,
      timestamp: row.createdAt.toISOString(),
    };
    if (this.pendingEvents) this.pendingEvents.push(event);
    else this.bus.emit(taskId, event);
    return event;
  }
  async listMessages(taskId: string): Promise<ResearchEvent[]> {
    const rows = await this.db
      .select()
      .from(schema.events)
      .where(
        and(
          eq(schema.events.taskId, taskId),
          inArray(schema.events.type, ["message.user", "message.assistant"]),
        ),
      )
      .orderBy(desc(schema.events.id))
      .limit(200);
    return rows.reverse().map((r) => ({
      id: String(r.id),
      taskId,
      type: r.type,
      data: r.data,
      timestamp: r.createdAt.toISOString(),
    }));
  }
  async listEvents(taskId: string, after = 0): Promise<ResearchEvent[]> {
    return (
      await this.db
        .select()
        .from(schema.events)
        .where(
          and(eq(schema.events.taskId, taskId), gt(schema.events.id, after)),
        )
        .orderBy(asc(schema.events.id))
        .limit(2000)
    ).map((r) => ({
      id: String(r.id),
      taskId,
      type: r.type,
      data: r.data,
      timestamp: r.createdAt.toISOString(),
    }));
  }
  async getBundle(taskId: string): Promise<ResearchBundle> {
    const task = await this.getTask(taskId);
    if (!task)
      throw Object.assign(new Error("研究任务不存在"), { statusCode: 404 });
    const evidence = await this.listEntities<
      ResearchBundle["evidence"][number]
    >(taskId, "evidence");
    const claims = await this.listEntities<ResearchBundle["claims"][number]>(
      taskId,
      "claims",
    );
    const consensus = await this.listEntities<
      ResearchBundle["consensus"][number]
    >(taskId, "consensus");
    const hypotheses = await this.listEntities<
      ResearchBundle["hypotheses"][number]
    >(taskId, "hypotheses");
    const assessments = await this.listEntities<
      ResearchBundle["assessments"][number]
    >(taskId, "assessments");
    const criteria = await this.listEntities<
      ResearchBundle["criteria"][number]
    >(taskId, "criteria");
    return {
      task,
      evidence,
      claims,
      consensus,
      hypotheses,
      assessments,
      criteria,
    };
  }
  async getStrategy(id: string) {
    const [row] = await this.db
      .select()
      .from(schema.strategies)
      .where(eq(schema.strategies.id, id));
    return row?.payload ?? null;
  }
  async getStrategyEvaluationRun(
    id: string,
  ): Promise<import("../domain/index.js").StrategyEvaluationRun | null> {
    const result = await this.pool.query(
      "SELECT payload FROM strategy_evaluation_runs WHERE id=$1",
      [id],
    );
    return result.rows[0]?.payload ?? null;
  }
  async listStrategyEvaluationRuns(
    tasksetVersion: string,
  ): Promise<import("../domain/index.js").StrategyEvaluationRun[]> {
    const result = await this.pool.query(
      "SELECT payload FROM strategy_evaluation_runs WHERE payload->>'tasksetVersion'=$1",
      [tasksetVersion],
    );
    return result.rows.map((r) => r.payload);
  }
  async saveStrategyEvaluationRun(
    run: import("../domain/index.js").StrategyEvaluationRun,
  ) {
    await this.pool.query(
      "INSERT INTO strategy_evaluation_runs(id,payload) VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET payload=EXCLUDED.payload",
      [run.id, JSON.stringify(run)],
    );
    return run;
  }
  async activateStrategy(id: string, evaluation: Record<string, unknown>) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('active-strategy',0))",
      );
      const candidate = await client.query(
        "SELECT payload FROM strategy_versions WHERE id=$1 FOR UPDATE",
        [id],
      );
      if (candidate.rows[0]?.payload.status !== "candidate")
        throw new Error("只能启用候选策略");
      const current = await client.query(
        "SELECT id,payload FROM strategy_versions WHERE payload->>'status'='active' FOR UPDATE",
      );
      if (current.rows[0]?.id !== candidate.rows[0].payload.parentId)
        throw Object.assign(new Error("有效父策略已改变，需要重新评测"), {
          statusCode: 409,
        });
      const run = await client.query(
        "SELECT payload FROM strategy_evaluation_runs WHERE id=$1 FOR SHARE",
        [evaluation.runId],
      );
      const { createHash } = await import("node:crypto");
      const digest = (value: string) =>
        createHash("sha256").update(value).digest("hex");
      if (
        !run.rows[0] ||
        run.rows[0].payload.baselineStrategyId !== current.rows[0].id ||
        run.rows[0].payload.candidateStrategyId !== id ||
        run.rows[0].payload.candidateInstructionsHash !==
          digest(candidate.rows[0].payload.instructions) ||
        run.rows[0].payload.baselineInstructionsHash !==
          digest(current.rows[0].payload.instructions)
      )
        throw Object.assign(new Error("策略评测记录与当前策略不一致"), {
          statusCode: 409,
        });
      await client.query(
        `UPDATE strategy_versions SET payload=jsonb_set(payload,'{status}','"retired"'::jsonb) WHERE payload->>'status'='active'`,
      );
      await client.query(
        "UPDATE strategy_versions SET payload=payload || $2::jsonb WHERE id=$1",
        [id, JSON.stringify({ status: "active", evaluation })],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    return this.getStrategy(id);
  }
  async listStrategies() {
    return (await this.db.select().from(schema.strategies)).map(
      (r) => r.payload,
    );
  }
  async saveStrategy(strategy: StrategyVersion) {
    await this.db
      .insert(schema.strategies)
      .values({ id: strategy.id, payload: strategy })
      .onConflictDoUpdate({
        target: schema.strategies.id,
        set: { payload: strategy },
      });
    return strategy;
  }
  async getSetting<T>(key: string): Promise<T | null> {
    const [row] = await this.db
      .select()
      .from(schema.settings)
      .where(eq(schema.settings.key, key));
    return (row?.value as T) ?? null;
  }
  async setSetting(key: string, value: unknown) {
    await this.db
      .insert(schema.settings)
      .values({ key, value })
      .onConflictDoUpdate({ target: schema.settings.key, set: { value } });
  }

  async listModelProviders(ownerId: string): Promise<ModelProviderRecord[]> {
    return this.db
      .select()
      .from(schema.modelProviders)
      .where(eq(schema.modelProviders.ownerId, ownerId))
      .orderBy(desc(schema.modelProviders.updatedAt));
  }

  async getModelProvider(ownerId: string, id: string) {
    const [row] = await this.db
      .select()
      .from(schema.modelProviders)
      .where(
        and(
          eq(schema.modelProviders.ownerId, ownerId),
          eq(schema.modelProviders.id, id),
        ),
      );
    return row ?? null;
  }

  async insertModelProvider(record: ModelProviderRecord) {
    const [row] = await this.db
      .insert(schema.modelProviders)
      .values({
        ...record,
        verifiedAt: record.verifiedAt ?? null,
        createdAt: record.createdAt ?? new Date(),
        updatedAt: record.updatedAt ?? new Date(),
      })
      .returning();
    if (!row) throw new Error("模型配置保存失败");
    return row;
  }

  async updateModelProvider(
    ownerId: string,
    id: string,
    patch: Partial<Omit<ModelProviderRecord, "id" | "ownerId">>,
  ) {
    const [row] = await this.db
      .update(schema.modelProviders)
      .set({ ...patch, updatedAt: new Date() })
      .where(
        and(
          eq(schema.modelProviders.ownerId, ownerId),
          eq(schema.modelProviders.id, id),
        ),
      )
      .returning();
    if (!row)
      throw Object.assign(new Error("自定义模型不存在"), { statusCode: 404 });
    return row;
  }

  async deleteModelProvider(ownerId: string, id: string) {
    const deleted = await this.db
      .delete(schema.modelProviders)
      .where(
        and(
          eq(schema.modelProviders.ownerId, ownerId),
          eq(schema.modelProviders.id, id),
        ),
      )
      .returning({ id: schema.modelProviders.id });
    if (!deleted.length)
      throw Object.assign(new Error("自定义模型不存在"), { statusCode: 404 });
  }
}
