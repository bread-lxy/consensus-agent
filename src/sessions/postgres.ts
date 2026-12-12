import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { UserPreferences } from "../extensions/request-context.js";
import type { FileScope } from "../research/file-store.js";
import type { WorkspaceSnapshot } from "../research/workspace.js";
import { SessionError, type Approval, type AuditRecord, type Checkpoint, type Operation, type RunState, type SessionLease, type SessionStore, type StoredSession } from "./types.js";

export class PostgresSessionStore implements SessionStore {
  constructor(readonly pool: Pool) {}
  async transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try { await client.query("BEGIN"); const result = await work(client); await client.query("COMMIT"); return result; }
    catch (error) { await client.query("ROLLBACK").catch(() => {}); if (error instanceof SessionError) throw error; throw new SessionError("SESSION_DATABASE_ERROR", "研究状态暂时无法保存或读取。"); }
    finally { client.release(); }
  }
  async create(session: StoredSession) {
    await this.transaction(async client => {
      await client.query("INSERT INTO research_sessions(owner_id,id,settings) VALUES($1,$2,$3)",
        [session.scope.ownerId, session.scope.sessionId, { limits: session.limits, researchContext: session.researchContext }]);
    });
  }
  async load(scope: FileScope): Promise<StoredSession | undefined> {
    return this.transaction(async client => {
      const row = (await client.query("SELECT settings,checkpoint,workspace,run FROM research_sessions WHERE owner_id=$1 AND id=$2", [scope.ownerId, scope.sessionId])).rows[0];
      return row ? { scope: { ...scope }, ...row.settings, checkpoint: row.checkpoint ?? undefined, workspace: row.workspace ?? undefined, run: row.run ?? undefined } : undefined;
    });
  }
  async acquire(scope: FileScope): Promise<SessionLease> {
    const client = await this.pool.connect(), controller = new AbortController(), token = randomUUID();
    const key = JSON.stringify([scope.ownerId, scope.sessionId]);
    let locked = false, released = false;
    const lost = () => controller.abort(new SessionError("SESSION_LEASE_LOST", "研究会话的执行连接已中断，请恢复会话后继续。"));
    client.on("error", lost); client.on("end", lost);
    try {
      locked = (await client.query<{ acquired: boolean }>("SELECT pg_try_advisory_lock(hashtextextended($1, 5817)) AS acquired", [key])).rows[0]!.acquired;
      if (!locked) throw new SessionError("SESSION_BUSY", "该研究会话已在其他服务实例运行。");
      const updated = await client.query("UPDATE research_sessions SET lease_token=$3 WHERE owner_id=$1 AND id=$2", [scope.ownerId, scope.sessionId, token]);
      if (!updated.rowCount) throw new SessionError("SESSION_NOT_FOUND", "研究会话不存在或不属于当前用户。");
    } catch (error) {
      if (locked) await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 5817))", [key]).catch(lost);
      client.removeListener("error", lost); client.removeListener("end", lost); client.release(controller.signal.aborted);
      if (error instanceof SessionError) throw error;
      throw new SessionError("SESSION_DATABASE_ERROR", "无法取得研究会话的执行权限。");
    }
    return { token, signal: controller.signal, release: async () => {
      if (released) return; released = true;
      try { if (!controller.signal.aborted) await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 5817))", [key]); }
      catch { lost(); }
      finally { client.removeListener("error", lost); client.removeListener("end", lost); client.release(controller.signal.aborted); }
    } };
  }
  private async mutate(scope: FileScope, token: string, work: (client: PoolClient) => Promise<void>) {
    await this.transaction(async client => {
      const row = await client.query("SELECT id FROM research_sessions WHERE owner_id=$1 AND id=$2 AND lease_token=$3 FOR UPDATE", [scope.ownerId, scope.sessionId, token]);
      if (!row.rowCount) throw new SessionError("SESSION_LEASE_LOST", "研究会话的执行权限已变更。");
      await work(client);
      await client.query("UPDATE research_sessions SET updated_at=clock_timestamp() WHERE owner_id=$1 AND id=$2", [scope.ownerId, scope.sessionId]);
    });
  }
  checkpoint(scope: FileScope, token: string, checkpoint: Checkpoint) {
    return this.mutate(scope, token, async client => { await client.query("UPDATE research_sessions SET checkpoint=$3 WHERE owner_id=$1 AND id=$2", [scope.ownerId, scope.sessionId, checkpoint]); });
  }
  workspace(scope: FileScope, token: string, snapshot: WorkspaceSnapshot) {
    return this.mutate(scope, token, async client => { await client.query("UPDATE research_sessions SET workspace=$3 WHERE owner_id=$1 AND id=$2", [scope.ownerId, scope.sessionId, snapshot]); });
  }
  run(scope: FileScope, token: string, run: RunState) {
    return this.mutate(scope, token, async client => { await client.query("UPDATE research_sessions SET run=$3 WHERE owner_id=$1 AND id=$2", [scope.ownerId, scope.sessionId, run]); });
  }
  operation(scope: FileScope, token: string, operation: Operation) {
    return this.mutate(scope, token, async client => { await client.query(`INSERT INTO research_operations(owner_id,session_id,id,record) VALUES($1,$2,$3,$4)
      ON CONFLICT(owner_id,session_id,id) DO UPDATE SET record=EXCLUDED.record`, [scope.ownerId, scope.sessionId, operation.id, operation]); });
  }
  async operations(scope: FileScope): Promise<Operation[]> {
    return this.transaction(async client => (await client.query("SELECT record FROM research_operations WHERE owner_id=$1 AND session_id=$2 ORDER BY record->>'startedAt',id", [scope.ownerId, scope.sessionId])).rows.map(row => row.record));
  }
  approval(scope: FileScope, token: string, approval: Approval) {
    return this.mutate(scope, token, async client => { await client.query("INSERT INTO research_approvals(owner_id,session_id,id,record) VALUES($1,$2,$3,$4)", [scope.ownerId, scope.sessionId, approval.id, approval]); });
  }
  async approvals(scope: FileScope): Promise<Approval[]> {
    return this.transaction(async client => (await client.query("SELECT record FROM research_approvals WHERE owner_id=$1 AND session_id=$2 ORDER BY record->>'createdAt'", [scope.ownerId, scope.sessionId])).rows.map(row => row.record));
  }
  async getApproval(scope: FileScope, id: string): Promise<Approval | undefined> {
    return this.transaction(async client => (await client.query("SELECT record FROM research_approvals WHERE owner_id=$1 AND session_id=$2 AND id=$3", [scope.ownerId, scope.sessionId, id])).rows[0]?.record);
  }
  async decide(scope: FileScope, id: string, status: Approval["status"], grantedLimit?: number): Promise<Approval | undefined> {
    if (status === "pending") throw new SessionError("APPROVAL_INVALID", "审批不能恢复为待确认状态。");
    return this.transaction(async client => {
      const found = await client.query("SELECT record FROM research_approvals WHERE owner_id=$1 AND session_id=$2 AND id=$3 FOR UPDATE", [scope.ownerId, scope.sessionId, id]);
      const record: Approval | undefined = found.rows[0]?.record;
      if (!record || record.status !== "pending") return undefined;
      if (Date.parse(record.expiresAt) <= Date.now()) status = "expired";
      if (status === "approved" && record.counter) {
        const grant = grantedLimit ?? record.requestedLimit!;
        if (!Number.isSafeInteger(grant) || grant < record.requestedLimit! || (record.maximum !== undefined && grant > record.maximum)) throw new SessionError("APPROVAL_LIMIT_INVALID", "批准额度必须覆盖本次请求，且不能超过服务端上限。");
        record.grantedLimit = grant;
      }
      record.status = status;
      await client.query("UPDATE research_approvals SET record=$4 WHERE owner_id=$1 AND session_id=$2 AND id=$3", [scope.ownerId, scope.sessionId, id, record]);
      return record;
    });
  }
  async audit(scope: FileScope, records: AuditRecord[]) {
    if (!records.length) return;
    await this.transaction(async client => { for (const record of records) await client.query("INSERT INTO research_audit(owner_id,session_id,id,record) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING", [scope.ownerId, scope.sessionId, record.id, record]); });
  }
  async getPreferences(ownerId: string): Promise<UserPreferences> {
    return this.transaction(async client => (await client.query("SELECT preferences FROM research_user_preferences WHERE owner_id=$1", [ownerId])).rows[0]?.preferences ?? {});
  }
  async setPreferences(ownerId: string, preferences: UserPreferences) {
    await this.transaction(async client => { await client.query("INSERT INTO research_user_preferences(owner_id,preferences) VALUES($1,$2) ON CONFLICT(owner_id) DO UPDATE SET preferences=EXCLUDED.preferences", [ownerId, preferences]); });
  }
  async abandoned(limit: number): Promise<FileScope[]> {
    return this.transaction(async client => (await client.query(`SELECT owner_id AS "ownerId", id AS "sessionId" FROM research_sessions
      WHERE jsonb_path_exists(workspace, '$.materials[*].calculation ? (@.sandboxId != null && (@.cleanup == "unconfirmed" || @.cleanup == "failed"))')
      ORDER BY updated_at LIMIT $1`, [Math.max(1, Math.min(100, limit))])).rows);
  }
}
