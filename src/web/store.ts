import type { Pool, PoolClient } from "pg";
import { DiscussionStateSchema, type ApiErrorBody, type DiscussionState, type QueuedInput, type RunView } from "@consensus/web-contracts";
import type { FileScope } from "../research/file-store.js";
import { WebError } from "./errors.js";

export interface ModelBinding { source: "personal" | "trial"; connectionId: string; providerId: string; modelId: string; identity: string }
export interface ResearchCreation { requestId: string; fingerprint: string; question: string; title?: string; parentSessionId?: string; discussion?: DiscussionState }
export interface CreatedResearch { sessionId: string; fingerprint: string }
export interface WebRequest extends FileScope {
  requestId: string; fingerprint: string; kind: "chat" | "resume" | "compact";
  status: "active" | "completed" | "failed" | "cancelled" | "interrupted";
  run?: RunView; error?: ApiErrorBody; nextRequestId?: string; notices?: Record<string, string>;
  discussion?: DiscussionState; expectedVersion?: number;
}
export interface WebStore {
  start(): Promise<void>;
  readonly signal?: AbortSignal;
  bind(scope: FileScope, binding: ModelBinding, creation?: ResearchCreation): Promise<void>;
  createdResearch(ownerId: string, requestId: string): Promise<CreatedResearch | undefined>;
  pendingTitle(scope: FileScope): Promise<string | undefined>;
  pendingTitles(limit: number): Promise<FileScope[]>;
  claimTitle(scope: FileScope): Promise<{ question: string; attempt: number } | undefined>;
  failTitle(scope: FileScope, question: string, delayMs: number): Promise<void>;
  retryTitle(scope: FileScope): Promise<boolean>;
  finishTitle(scope: FileScope, question: string, title?: string): Promise<void>;
  binding(scope: FileScope): Promise<ModelBinding | undefined>;
  discussion(scope: FileScope): Promise<DiscussionState | undefined>;
  checkpointDiscussion(request: WebRequest, state: DiscussionState): Promise<void>;
  request(scope: FileScope, requestId: string): Promise<WebRequest | undefined>;
  latestRequest(scope: FileScope): Promise<WebRequest | undefined>;
  interruptOrphans(scope: FileScope): Promise<void>;
  handoff(previous: WebRequest, next: WebRequest): Promise<void>;
  claim(request: WebRequest): Promise<{ created: boolean; request: WebRequest }>;
  update(request: WebRequest): Promise<void>;
  inputs(scope: FileScope): Promise<QueuedInput[]>;
  saveInputs(scope: FileScope, inputs: QueuedInput[]): Promise<void>;
  parent(scope: FileScope): Promise<string | undefined>;
  close(): Promise<void>;
}
interface RequestRow {
  request_id: string; fingerprint: string; kind: WebRequest["kind"]; status: WebRequest["status"];
  run: RunView | null; error: ApiErrorBody | null; next_request_id: string | null; notices: Record<string, string>; discussion: DiscussionState | null; expected_version: string | number | null;
}
function requestFromRow(scope: FileScope, row?: RequestRow): WebRequest | undefined {
  return row ? { ...scope, requestId: row.request_id, fingerprint: row.fingerprint, kind: row.kind, status: row.status,
    run: row.run ?? undefined, error: row.error ?? undefined, nextRequestId: row.next_request_id ?? undefined, notices: row.notices ?? {},
    discussion: row.discussion ? DiscussionStateSchema.parse(row.discussion) : undefined, expectedVersion: row.expected_version == null ? undefined : Number(row.expected_version) } : undefined;
}
const requestConflict = () => new WebError("REQUEST_CONFLICT", "请求记录与当前操作不一致，请重新读取会话状态。", 409);
const discussionConflict = () => new WebError("DISCUSSION_CONFLICT", "讨论内容已经更新，请重新读取当前问题后提交。", 409);
/** 每次登记或结束讨论请求只推进一个版本；重试由已保存的请求记录识别。 */
export function validateDiscussionWrite(request: Pick<WebRequest, "discussion" | "expectedVersion">) {
  if (request.discussion === undefined && request.expectedVersion === undefined) return undefined;
  if (request.discussion === undefined || request.expectedVersion === undefined) throw discussionConflict();
  const state = DiscussionStateSchema.parse(request.discussion);
  if (!Number.isSafeInteger(request.expectedVersion) || request.expectedVersion! < 0 || state.version !== request.expectedVersion! + 1) throw discussionConflict();
  return state;
}
export function validateDiscussionCheckpoint(request: WebRequest, state: DiscussionState) {
  const value = DiscussionStateSchema.parse(state), registered = validateDiscussionWrite(request);
  if (request.status !== "active" || !registered) throw requestConflict();
  if (value.version !== registered.version || (value.pending && value.pending.version !== value.version + 1)) throw discussionConflict();
  return value;
}
export class PostgresWebStore implements WebStore {
  private lease?: PoolClient;
  private readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  constructor(readonly pool: Pool) {}
  async start() {
    if (this.lease) return;
    const client = await this.pool.connect();
    try {
      const row = await client.query<{ acquired: boolean }>("SELECT pg_try_advisory_lock(58217, 2) AS acquired");
      if (!row.rows[0]?.acquired) throw new WebError("WEB_INSTANCE_BUSY", "当前数据库已有 Web 执行实例。", 409);
      this.lease = client;
      client.on("error", this.lost); client.on("end", this.lost);
      // 持有实例锁后才将上一个进程的未完成请求标为中断，绝不自动重放。
      await client.query("UPDATE web_requests SET status='interrupted',updated_at=clock_timestamp() WHERE status='active'");
    } catch (error) {
      await client.query("SELECT pg_advisory_unlock(58217, 2)").catch(() => {});
      client.release(true); this.lease = undefined; throw error;
    }
  }
  private lost = () => { this.controller.abort(new Error("Web 数据库执行连接已断开")); };
  private writer() {
    if (!this.lease || this.signal.aborted) throw new WebError("WEB_LEASE_LOST", "Web 执行连接不可用。", 503);
    // 所有 Web 写入都使用持锁连接。该连接消失后，旧进程不能借其他连接继续写入。
    return this.lease;
  }
  async bind(scope: FileScope, binding: ModelBinding, creation?: ResearchCreation) {
    const discussion = creation?.discussion && DiscussionStateSchema.parse(creation.discussion);
    if (discussion && discussion.version !== 0) throw discussionConflict();
    await this.writer().query(`INSERT INTO web_sessions(owner_id,session_id,binding,title,creation_request_id,creation_fingerprint,initial_question,title_source,title_status,parent_session_id,discussion)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [scope.ownerId, scope.sessionId, binding,
      creation?.title ?? (creation ? provisionalTitle(creation.question) : "新研究"), creation?.requestId ?? null, creation?.fingerprint ?? null,
      creation?.question ?? null, creation && !creation.title ? "automatic" : "manual", creation && !creation.title ? "pending" : "ready", creation?.parentSessionId ?? null, discussion ?? null]);
  }
  async createdResearch(ownerId: string, requestId: string): Promise<CreatedResearch | undefined> {
    const row = (await this.pool.query("SELECT session_id,creation_fingerprint FROM web_sessions WHERE owner_id=$1 AND creation_request_id=$2", [ownerId, requestId])).rows[0];
    return row ? { sessionId: row.session_id, fingerprint: row.creation_fingerprint } : undefined;
  }
  async pendingTitle(scope: FileScope): Promise<string | undefined> {
    const row = (await this.pool.query("SELECT initial_question FROM web_sessions WHERE owner_id=$1 AND session_id=$2 AND title_source='automatic' AND title_status='pending'", [scope.ownerId, scope.sessionId])).rows[0];
    return row?.initial_question ?? undefined;
  }
  async finishTitle(scope: FileScope, question: string, title?: string) {
    // 用户在生成期间重命名后，条件更新不会覆盖手动名称。
    await this.writer().query(`UPDATE web_sessions SET title=COALESCE($4,title),title_status=$5,updated_at=clock_timestamp(),
      title_generated_at=CASE WHEN $4::text IS NOT NULL THEN clock_timestamp() ELSE title_generated_at END
      WHERE owner_id=$1 AND session_id=$2 AND initial_question=$3 AND title_source='automatic' AND title_status='pending'`,
    [scope.ownerId, scope.sessionId, question, title ?? null, title ? "ready" : "failed"]);
  }
  async pendingTitles(limit: number): Promise<FileScope[]> {
    // 第三次请求中断也必须结束自动重试，避免每次发布都重新消耗额度。
    await this.writer().query("UPDATE web_sessions SET title_status='failed' WHERE title_source='automatic' AND title_status='pending' AND title_attempts>=3 AND title_next_attempt_at<=clock_timestamp()");
    return (await this.pool.query(`SELECT owner_id,session_id FROM web_sessions WHERE title_source='automatic' AND title_status='pending'
      AND title_next_attempt_at<=clock_timestamp() ORDER BY title_next_attempt_at,owner_id,session_id LIMIT $1`, [limit])).rows.map(row => ({ ownerId: row.owner_id, sessionId: row.session_id }));
  }
  async claimTitle(scope: FileScope) {
    const row = (await this.writer().query(`UPDATE web_sessions SET title_attempts=title_attempts+1,title_next_attempt_at=clock_timestamp()+interval '90 seconds'
      WHERE owner_id=$1 AND session_id=$2 AND title_source='automatic' AND title_status='pending'
      AND title_attempts<3 AND title_next_attempt_at<=clock_timestamp() RETURNING initial_question,title_attempts`, [scope.ownerId, scope.sessionId])).rows[0];
    return row?.initial_question ? { question: row.initial_question as string, attempt: row.title_attempts as number } : undefined;
  }
  async failTitle(scope: FileScope, question: string, delayMs: number) {
    await this.writer().query(`UPDATE web_sessions SET title_status=CASE WHEN title_attempts>=3 THEN 'failed' ELSE 'pending' END,
      title_next_attempt_at=clock_timestamp()+($4::double precision*interval '1 millisecond'),updated_at=clock_timestamp()
      WHERE owner_id=$1 AND session_id=$2 AND initial_question=$3 AND title_source='automatic' AND title_status='pending'`, [scope.ownerId, scope.sessionId, question, delayMs]);
  }
  async retryTitle(scope: FileScope) {
    const result = await this.writer().query(`UPDATE web_sessions SET title_status='pending',title_attempts=0,title_next_attempt_at=clock_timestamp(),updated_at=clock_timestamp()
      WHERE owner_id=$1 AND session_id=$2 AND title_source='automatic' AND title_status='failed' RETURNING session_id`, [scope.ownerId, scope.sessionId]);
    return Boolean(result.rowCount);
  }
  async binding(scope: FileScope) {
    const result = await this.pool.query("SELECT binding FROM web_sessions WHERE owner_id=$1 AND session_id=$2", [scope.ownerId, scope.sessionId]);
    return result.rows[0]?.binding as ModelBinding | undefined;
  }
  async discussion(scope: FileScope): Promise<DiscussionState | undefined> {
    const value = (await this.pool.query("SELECT discussion FROM web_sessions WHERE owner_id=$1 AND session_id=$2", [scope.ownerId, scope.sessionId])).rows[0]?.discussion;
    return value == null ? undefined : DiscussionStateSchema.parse(value);
  }
  async checkpointDiscussion(request: WebRequest, state: DiscussionState) {
    const value = validateDiscussionCheckpoint(request, state);
    // 保留当前请求版本；工具成功前保存提案与已用次数，退出后仍能恢复等待状态。
    const result = await this.writer().query(`UPDATE web_sessions w SET discussion=$6,updated_at=clock_timestamp()
      WHERE w.owner_id=$1 AND w.session_id=$2 AND (w.discussion->>'version')::bigint=$7
        AND EXISTS(SELECT 1 FROM web_requests r WHERE r.owner_id=w.owner_id AND r.session_id=w.session_id
          AND r.request_id=$3 AND r.fingerprint=$4 AND r.kind=$5 AND r.status='active'
          AND (r.discussion->>'version')::bigint=$7 AND r.expected_version=$8)
        AND (w.discussion->'pending' IS NULL OR w.discussion->'pending'='null'::jsonb OR w.discussion->'pending'=($6::jsonb->'pending'))
        AND COALESCE((w.discussion->>'searches')::bigint,0)<=COALESCE(($6::jsonb->>'searches')::bigint,0)
        AND COALESCE((w.discussion->>'reads')::bigint,0)<=COALESCE(($6::jsonb->>'reads')::bigint,0)
        AND COALESCE((w.discussion->>'elapsedMs')::bigint,0)<=COALESCE(($6::jsonb->>'elapsedMs')::bigint,0)
      RETURNING w.session_id`, [request.ownerId, request.sessionId, request.requestId, request.fingerprint, request.kind, value, value.version, request.expectedVersion]);
    if (result.rowCount === 1) return;
    const prior = await this.request(request, request.requestId);
    if (prior?.status === "active" && prior.fingerprint === request.fingerprint && prior.kind === request.kind
      && prior.discussion?.version === value.version && prior.expectedVersion === request.expectedVersion) throw discussionConflict();
    throw requestConflict();
  }
  async request(scope: FileScope, requestId: string): Promise<WebRequest | undefined> {
    const result = await this.pool.query<RequestRow>("SELECT * FROM web_requests WHERE owner_id=$1 AND session_id=$2 AND request_id=$3", [scope.ownerId, scope.sessionId, requestId]);
    return requestFromRow(scope, result.rows[0]);
  }
  async latestRequest(scope: FileScope): Promise<WebRequest | undefined> {
    const result = await this.pool.query<RequestRow>("SELECT * FROM web_requests WHERE owner_id=$1 AND session_id=$2 ORDER BY created_at DESC,request_id DESC LIMIT 1", [scope.ownerId, scope.sessionId]);
    return requestFromRow(scope, result.rows[0]);
  }
  /** 调用者已占据该会话入口，并确认不存在旧的内存运行；读取接口不调用此方法。 */
  async interruptOrphans(scope: FileScope) {
    await this.writer().query("UPDATE web_requests SET status='interrupted',updated_at=clock_timestamp() WHERE owner_id=$1 AND session_id=$2 AND status='active'", [scope.ownerId, scope.sessionId]);
  }
  async handoff(previous: WebRequest, next: WebRequest) {
    const discussion = validateDiscussionWrite(next);
    if (previous.discussion !== undefined || previous.expectedVersion !== undefined) throw requestConflict();
    if (previous.status !== "completed" || next.status !== "active" || previous.ownerId !== next.ownerId || previous.sessionId !== next.sessionId
      || previous.requestId === next.requestId || next.nextRequestId !== undefined || (previous.nextRequestId !== undefined && previous.nextRequestId !== next.requestId)) throw requestConflict();
    const values = [previous.ownerId, previous.sessionId, previous.requestId, previous.fingerprint, previous.kind, previous.run ?? null,
      previous.error ?? null, previous.notices ?? {}, next.requestId, next.fingerprint, next.kind, next.run ?? null, next.error ?? null, next.notices ?? {}, discussion ?? null, next.expectedVersion ?? null];
    // INSERT 依赖 UPDATE 的 RETURNING；任一写入失败时整条语句回滚，不留下完成一半的交接。
    try {
      const result = await this.writer().query(`WITH advanced AS (
        UPDATE web_sessions SET discussion=$15,updated_at=clock_timestamp()
        WHERE owner_id=$1 AND session_id=$2 AND $15::jsonb IS NOT NULL AND (discussion->>'version')::bigint=$16
          AND EXISTS(SELECT 1 FROM web_requests WHERE owner_id=$1 AND session_id=$2 AND request_id=$3
            AND fingerprint=$4 AND kind=$5 AND status='active' AND next_request_id IS NULL AND discussion IS NULL AND expected_version IS NULL)
        RETURNING session_id
      ), ended AS (
        UPDATE web_requests SET status='completed',run=$6,error=$7,notices=$8,next_request_id=$9,updated_at=clock_timestamp()
        WHERE owner_id=$1 AND session_id=$2 AND request_id=$3 AND fingerprint=$4 AND kind=$5 AND status='active' AND next_request_id IS NULL AND discussion IS NULL AND expected_version IS NULL
          AND ($15::jsonb IS NULL OR EXISTS(SELECT 1 FROM advanced))
        RETURNING owner_id,session_id
      ) INSERT INTO web_requests(owner_id,session_id,request_id,fingerprint,kind,status,run,error,notices,discussion,expected_version)
        SELECT owner_id,session_id,$9,$10,$11,'active',$12,$13,$14,$15,$16 FROM ended RETURNING request_id`, values);
      if (result.rowCount === 1) return;
    } catch (error) {
      // 唯一约束冲突只可能是已登记请求或其他活动请求，下面核对完整交接关系。
      if ((error as { code?: string }).code !== "23505") throw error;
    }
    // 上次写入已提交但回执丢失时，重复调用仅验证原记录；后继可能已经执行完毕。
    const result = await this.writer().query(`SELECT p.request_id FROM web_requests p JOIN web_requests n
      ON n.owner_id=p.owner_id AND n.session_id=p.session_id AND n.request_id=p.next_request_id
      WHERE p.owner_id=$1 AND p.session_id=$2 AND p.request_id=$3 AND p.fingerprint=$4 AND p.kind=$5
        AND p.status='completed' AND p.discussion IS NULL AND p.expected_version IS NULL AND p.run IS NOT DISTINCT FROM $6::jsonb AND p.error IS NOT DISTINCT FROM $7::jsonb
        AND p.notices=$8::jsonb AND p.next_request_id=$9 AND n.fingerprint=$10 AND n.kind=$11`, values.slice(0, 11));
    if (result.rowCount !== 1) {
      const prior = discussion && await this.request(previous, previous.requestId);
      if (prior && prior.status === "active" && prior.fingerprint === previous.fingerprint && prior.kind === previous.kind
        && prior.nextRequestId === undefined && !await this.request(next, next.requestId)) throw discussionConflict();
      throw requestConflict();
    }
  }
  async claim(request: WebRequest) {
    const discussion = validateDiscussionWrite(request);
    try {
      if (discussion) {
        // 状态更新与请求登记在同一条语句中完成，唯一约束冲突会撤销状态更新。
        const result = await this.writer().query(`WITH advanced AS (
          UPDATE web_sessions SET discussion=$6,updated_at=clock_timestamp()
          WHERE owner_id=$1 AND session_id=$2 AND (discussion->>'version')::bigint=$7
            AND NOT EXISTS(SELECT 1 FROM web_requests WHERE owner_id=$1 AND session_id=$2 AND request_id=$3)
          RETURNING owner_id,session_id
        ) INSERT INTO web_requests(owner_id,session_id,request_id,fingerprint,kind,status,discussion,expected_version)
          SELECT owner_id,session_id,$3,$4,$5,'active',$6,$7 FROM advanced RETURNING request_id`,
        [request.ownerId, request.sessionId, request.requestId, request.fingerprint, request.kind, discussion, request.expectedVersion]);
        if (result.rowCount !== 1) {
          const prior = await this.request(request, request.requestId);
          if (prior) return { created: false, request: prior };
          throw discussionConflict();
        }
      } else {
        await this.writer().query("INSERT INTO web_requests(owner_id,session_id,request_id,fingerprint,kind,status) VALUES($1,$2,$3,$4,$5,'active')",
          [request.ownerId, request.sessionId, request.requestId, request.fingerprint, request.kind]);
      }
      return { created: true, request };
    } catch (error) {
      if ((error as { code?: string }).code !== "23505") throw error;
      const prior = await this.request(request, request.requestId);
      if (prior) return { created: false, request: prior };
      throw new WebError("SESSION_BUSY", "本会话已有运行中的请求。", 409);
    }
  }
  async update(request: WebRequest) {
    const discussion = validateDiscussionWrite(request);
    const values = [request.ownerId, request.sessionId, request.requestId, request.status, request.run ?? null, request.error ?? null,
      request.fingerprint, request.kind, request.notices ?? {}, request.nextRequestId ?? null, discussion ?? null, request.expectedVersion ?? null];
    if (discussion && request.status !== "active") {
      // 已完成请求重试仅核对它自己的快照，不能覆盖后来请求推进的会话状态。
      const result = await this.writer().query(`WITH current_request AS MATERIALIZED (
        SELECT * FROM web_requests WHERE owner_id=$1 AND session_id=$2 AND request_id=$3 AND fingerprint=$7 AND kind=$8
          AND ($10::uuid IS NULL OR next_request_id=$10)
          AND ((status='active' AND (discussion->>'version')::bigint=$12) OR
            (status=$4 AND run IS NOT DISTINCT FROM $5::jsonb AND error IS NOT DISTINCT FROM $6::jsonb
              AND notices=$9::jsonb AND discussion=$11::jsonb AND expected_version=$12)) FOR UPDATE
      ), advanced AS (
        UPDATE web_sessions SET discussion=$11,updated_at=clock_timestamp()
        WHERE owner_id=$1 AND session_id=$2 AND (discussion->>'version')::bigint=$12
          AND EXISTS(SELECT 1 FROM current_request WHERE status='active') RETURNING session_id
      ) UPDATE web_requests r SET status=$4,run=$5,error=$6,notices=$9,discussion=$11,expected_version=$12,updated_at=clock_timestamp()
        FROM current_request c WHERE r.owner_id=c.owner_id AND r.session_id=c.session_id AND r.request_id=c.request_id
          AND (c.status<>'active' OR EXISTS(SELECT 1 FROM advanced)) RETURNING r.request_id`, values);
      if (result.rowCount === 1) return;
      const prior = await this.request(request, request.requestId);
      if (prior?.status === "active" && prior.fingerprint === request.fingerprint && prior.kind === request.kind
        && (request.nextRequestId === undefined || request.nextRequestId === prior.nextRequestId)) throw discussionConflict();
      throw requestConflict();
    }
    const result = await this.writer().query(`UPDATE web_requests SET status=$4,run=$5,error=$6,notices=$9,discussion=$11,expected_version=$12,updated_at=clock_timestamp()
      WHERE owner_id=$1 AND session_id=$2 AND request_id=$3 AND fingerprint=$7 AND kind=$8
        AND ($10::uuid IS NULL OR next_request_id=$10)
        AND ((discussion IS NULL AND $11::jsonb IS NULL AND expected_version IS NULL AND $12::bigint IS NULL)
          OR ((discussion->>'version')::bigint=($11::jsonb->>'version')::bigint AND expected_version=$12))
        AND (status='active' OR (status=$4 AND run IS NOT DISTINCT FROM $5::jsonb
          AND error IS NOT DISTINCT FROM $6::jsonb AND notices=$9::jsonb)) RETURNING request_id`, values);
    if (result.rowCount !== 1) throw requestConflict();
  }
  async inputs(scope: FileScope): Promise<QueuedInput[]> {
    return (await this.pool.query("SELECT inputs FROM web_sessions WHERE owner_id=$1 AND session_id=$2", [scope.ownerId, scope.sessionId])).rows[0]?.inputs ?? [];
  }
  async saveInputs(scope: FileScope, inputs: QueuedInput[]) {
    await this.writer().query("UPDATE web_sessions SET inputs=$3,updated_at=clock_timestamp() WHERE owner_id=$1 AND session_id=$2", [scope.ownerId, scope.sessionId, JSON.stringify(inputs)]);
  }
  async parent(scope: FileScope): Promise<string | undefined> {
    return (await this.pool.query("SELECT parent_session_id FROM web_sessions WHERE owner_id=$1 AND session_id=$2", [scope.ownerId, scope.sessionId])).rows[0]?.parent_session_id ?? undefined;
  }
  async close() {
    const client = this.lease; this.lease = undefined;
    if (!client) return;
    client.removeListener("error", this.lost); client.removeListener("end", this.lost);
    try { if (!this.signal.aborted) await client.query("SELECT pg_advisory_unlock(58217, 2)"); }
    finally { client.release(this.signal.aborted); }
  }
}

export function provisionalTitle(question: string) { return question.trim().replace(/\s+/g, " ").slice(0, 80); }
