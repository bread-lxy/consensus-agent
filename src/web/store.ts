import type { Pool, PoolClient } from "pg";
import type { ApiErrorBody, QueuedInput, RunView } from "@consensus/web-contracts";
import type { FileScope } from "../research/file-store.js";
import { WebError } from "./errors.js";

export interface ModelBinding { source: "personal" | "trial"; connectionId: string; providerId: string; modelId: string; identity: string }
export interface ResearchCreation { requestId: string; fingerprint: string; question: string; title?: string; parentSessionId?: string }
export interface CreatedResearch { sessionId: string; fingerprint: string }
export interface WebRequest extends FileScope {
  requestId: string; fingerprint: string; kind: "chat" | "resume" | "compact";
  status: "active" | "completed" | "failed" | "cancelled" | "interrupted";
  run?: RunView; error?: ApiErrorBody;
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
  request(scope: FileScope, requestId: string): Promise<WebRequest | undefined>;
  claim(request: WebRequest): Promise<{ created: boolean; request: WebRequest }>;
  update(request: WebRequest): Promise<void>;
  inputs(scope: FileScope): Promise<QueuedInput[]>;
  saveInputs(scope: FileScope, inputs: QueuedInput[]): Promise<void>;
  parent(scope: FileScope): Promise<string | undefined>;
  close(): Promise<void>;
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
    await this.writer().query(`INSERT INTO web_sessions(owner_id,session_id,binding,title,creation_request_id,creation_fingerprint,initial_question,title_source,title_status,parent_session_id)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [scope.ownerId, scope.sessionId, binding,
      creation?.title ?? (creation ? provisionalTitle(creation.question) : "新研究"), creation?.requestId ?? null, creation?.fingerprint ?? null,
      creation?.question ?? null, creation && !creation.title ? "automatic" : "manual", creation && !creation.title ? "pending" : "ready", creation?.parentSessionId ?? null]);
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
  async request(scope: FileScope, requestId: string): Promise<WebRequest | undefined> {
    const result = await this.pool.query("SELECT * FROM web_requests WHERE owner_id=$1 AND session_id=$2 AND request_id=$3", [scope.ownerId, scope.sessionId, requestId]);
    const row = result.rows[0];
    return row ? { ...scope, requestId, fingerprint: row.fingerprint, kind: row.kind, status: row.status, run: row.run ?? undefined, error: row.error ?? undefined } : undefined;
  }
  async claim(request: WebRequest) {
    try {
      await this.writer().query("INSERT INTO web_requests(owner_id,session_id,request_id,fingerprint,kind,status) VALUES($1,$2,$3,$4,$5,'active')",
        [request.ownerId, request.sessionId, request.requestId, request.fingerprint, request.kind]);
      return { created: true, request };
    } catch (error) {
      if ((error as { code?: string }).code !== "23505") throw error;
      const prior = await this.request(request, request.requestId);
      if (prior) return { created: false, request: prior };
      throw new WebError("SESSION_BUSY", "本会话已有运行中的请求。", 409);
    }
  }
  async update(request: WebRequest) {
    await this.writer().query("UPDATE web_requests SET status=$4,run=$5,error=$6,updated_at=clock_timestamp() WHERE owner_id=$1 AND session_id=$2 AND request_id=$3",
      [request.ownerId, request.sessionId, request.requestId, request.status, request.run ?? null, request.error ?? null]);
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
