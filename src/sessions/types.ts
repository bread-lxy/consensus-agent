import type { FileEntry } from "@earendil-works/pi-coding-agent";
import type { UserPreferences } from "../extensions/request-context.js";
import type { FileScope } from "../research/file-store.js";
import type { ResearchLimits } from "../research/limits.js";
import type { WorkspaceSnapshot } from "../research/workspace.js";
import type { ResearchContext } from "../prompts.js";

export interface RunLimits { modelRequests?: number; toolCalls?: number; calculations?: number; maxDurationMs?: number }
export type Counter = "modelRequests" | "toolCalls" | "calculations";
export interface RunState {
  id: string; prompt: string; startedAt: string;
  status: "running" | "completed" | "failed" | "cancelled" | "interrupted";
  used: Record<Counter, number>; limits: RunLimits; hardLimits: RunLimits; reason?: string;
}
export interface Checkpoint {
  version: 1; entries: FileEntry[]; leafId: string | null;
  /** 兼容旧检查点；新记录使用独立保存的 workspace，避免重复复制材料正文。 */
  workspace?: WorkspaceSnapshot;
  savedAt: string; runId?: string;
}
export interface StoredSession {
  scope: FileScope; limits: ResearchLimits; researchContext: ResearchContext;
  checkpoint?: Checkpoint; workspace?: WorkspaceSnapshot; run?: RunState;
}
export interface Operation {
  id: string; runId: string; toolCallId: string; toolName: string; input: Record<string, unknown>;
  status: "started" | "succeeded" | "failed" | "unknown"; startedAt: string; endedAt?: string; error?: string;
}
export interface Approval {
  id: string; runId: string; kind: "tool" | "budget" | "recovery"; subject: string;
  status: "pending" | "approved" | "rejected" | "expired" | "cancelled";
  createdAt: string; expiresAt: string; binding: string;
  counter?: Counter; requestedLimit?: number; maximum?: number; grantedLimit?: number;
}
export interface AuditRecord { id: string; runId?: string; sequence: number; type: string; at: string; data: unknown }
export interface SessionLease { token: string; signal: AbortSignal; release(): Promise<void> }

/** 恢复状态需要确认写入；审计写入由独立后台任务调用。 */
export interface SessionStore {
  create(session: StoredSession): Promise<void>;
  load(scope: FileScope): Promise<StoredSession | undefined>;
  acquire(scope: FileScope): Promise<SessionLease>;
  checkpoint(scope: FileScope, token: string, checkpoint: Checkpoint): Promise<void>;
  workspace(scope: FileScope, token: string, snapshot: WorkspaceSnapshot): Promise<void>;
  run(scope: FileScope, token: string, run: RunState): Promise<void>;
  operation(scope: FileScope, token: string, operation: Operation): Promise<void>;
  operations(scope: FileScope): Promise<Operation[]>;
  approval(scope: FileScope, token: string, approval: Approval): Promise<void>;
  getApproval(scope: FileScope, id: string): Promise<Approval | undefined>;
  approvals(scope: FileScope): Promise<Approval[]>;
  decide(scope: FileScope, id: string, status: Approval["status"], grantedLimit?: number): Promise<Approval | undefined>;
  audit(scope: FileScope, records: AuditRecord[]): Promise<void>;
  getPreferences(ownerId: string): Promise<UserPreferences>;
  setPreferences(ownerId: string, preferences: UserPreferences): Promise<void>;
  abandoned(limit: number): Promise<FileScope[]>;
}

export class SessionError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = "SessionError"; }
}
