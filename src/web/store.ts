import type { Pool, PoolClient } from "pg";
import type { ApiErrorBody, RunView } from "@consensus/web-contracts";
import type { FileScope } from "../research/file-store.js";
import { WebError } from "./errors.js";

export interface ModelBinding { source: "personal" | "trial"; connectionId: string; providerId: string; modelId: string; identity: string }
export interface WebRequest extends FileScope {
  requestId: string; fingerprint: string; kind: "chat" | "resume" | "compact";
  status: "active" | "completed" | "failed" | "cancelled" | "interrupted";
  run?: RunView; error?: ApiErrorBody;
}
export interface WebStore {
  start(): Promise<void>;
  readonly signal?: AbortSignal;
  bind(scope: FileScope, binding: ModelBinding): Promise<void>;
  binding(scope: FileScope): Promise<ModelBinding | undefined>;
  request(scope: FileScope, requestId: string): Promise<WebRequest | undefined>;
  claim(request: WebRequest): Promise<{ created: boolean; request: WebRequest }>;
  update(request: WebRequest): Promise<void>;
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
  async bind(scope: FileScope, binding: ModelBinding) {
    await this.writer().query("INSERT INTO web_sessions(owner_id,session_id,binding) VALUES($1,$2,$3)", [scope.ownerId, scope.sessionId, binding]);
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
  async close() {
    const client = this.lease; this.lease = undefined;
    if (!client) return;
    client.removeListener("error", this.lost); client.removeListener("end", this.lost);
    try { if (!this.signal.aborted) await client.query("SELECT pg_advisory_unlock(58217, 2)"); }
    finally { client.release(this.signal.aborted); }
  }
}
