import { randomUUID } from "node:crypto";
import type { FileScope } from "../../src/research/file-store.js";
import type { WorkspaceSnapshot } from "../../src/research/workspace.js";
import type { UserPreferences } from "../../src/extensions/request-context.js";
import { SessionError, type Approval, type AuditRecord, type Checkpoint, type Operation, type RunState, type SessionStore, type StoredSession } from "../../src/sessions/types.js";

type Data = StoredSession & { operations: Map<string, Operation>; approvals: Map<string, Approval>; audit: AuditRecord[]; token?: string };
export class MemorySessionStore implements SessionStore {
  readonly sessions = new Map<string, Data>();
  private readonly locks = new Map<string, AbortController>();
  private readonly preferences = new Map<string, UserPreferences>();
  failAudit = false;
  key(scope: FileScope) { return JSON.stringify([scope.ownerId, scope.sessionId]); }
  data(scope: FileScope) {
    const data = this.sessions.get(this.key(scope));
    if (!data) throw new SessionError("SESSION_NOT_FOUND", "没有该会话。");
    return data;
  }
  private writable(scope: FileScope, token: string) {
    const data = this.data(scope);
    if (data.token !== token) throw new SessionError("SESSION_LEASE_LOST", "执行权限已变更。");
    return data;
  }
  async create(session: StoredSession) { this.sessions.set(this.key(session.scope), { ...structuredClone(session), operations: new Map(), approvals: new Map(), audit: [] }); }
  async load(scope: FileScope): Promise<StoredSession | undefined> {
    const data = this.sessions.get(this.key(scope));
    if (!data) return undefined;
    return structuredClone({ scope: data.scope, limits: data.limits, researchContext: data.researchContext, checkpoint: data.checkpoint, workspace: data.workspace, run: data.run });
  }
  async acquire(scope: FileScope) {
    const key = this.key(scope), data = this.data(scope);
    if (this.locks.has(key)) throw new SessionError("SESSION_BUSY", "会话正在使用。");
    const controller = new AbortController(), token = randomUUID();
    data.token = token; this.locks.set(key, controller);
    return { token, signal: controller.signal, release: async () => { if (this.locks.get(key) === controller) this.locks.delete(key); } };
  }
  async checkpoint(scope: FileScope, token: string, checkpoint: Checkpoint) { this.writable(scope, token).checkpoint = structuredClone(checkpoint); }
  async workspace(scope: FileScope, token: string, snapshot: WorkspaceSnapshot) { this.writable(scope, token).workspace = structuredClone(snapshot); }
  async run(scope: FileScope, token: string, run: RunState) { this.writable(scope, token).run = structuredClone(run); }
  async operation(scope: FileScope, token: string, operation: Operation) { this.writable(scope, token).operations.set(operation.id, structuredClone(operation)); }
  async operations(scope: FileScope) { return structuredClone([...this.data(scope).operations.values()]); }
  async approval(scope: FileScope, token: string, approval: Approval) { this.writable(scope, token).approvals.set(approval.id, structuredClone(approval)); }
  async approvals(scope: FileScope) { return structuredClone([...this.data(scope).approvals.values()]); }
  async getApproval(scope: FileScope, id: string) { return structuredClone(this.data(scope).approvals.get(id)); }
  async decide(scope: FileScope, id: string, status: Approval["status"], grantedLimit?: number) {
    const record = this.data(scope).approvals.get(id);
    if (!record || record.status !== "pending") return undefined;
    if (Date.now() >= Date.parse(record.expiresAt)) status = "expired";
    if (status === "approved" && record.counter) {
      const grant = grantedLimit ?? record.requestedLimit!;
      if (grant < record.requestedLimit! || grant > (record.maximum ?? Infinity)) throw new SessionError("APPROVAL_LIMIT_INVALID", "额度无效。");
      record.grantedLimit = grant;
    }
    record.status = status; return structuredClone(record);
  }
  async audit(scope: FileScope, records: AuditRecord[]) { if (this.failAudit) throw new Error("unavailable"); this.data(scope).audit.push(...structuredClone(records)); }
  async getPreferences(ownerId: string) { return structuredClone(this.preferences.get(ownerId) ?? {}); }
  async setPreferences(ownerId: string, preferences: UserPreferences) { this.preferences.set(ownerId, structuredClone(preferences)); }
  async abandoned(limit: number) { return [...this.sessions.values()].slice(0, limit).map(data => data.scope); }
}
