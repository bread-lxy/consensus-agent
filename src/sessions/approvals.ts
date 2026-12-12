import { randomUUID } from "node:crypto";
import type { FileScope } from "../research/file-store.js";
import { SessionError, type Approval, type SessionStore } from "./types.js";

export class Approvals {
  private readonly waiting = new Map<string, () => void>();
  constructor(private readonly store: SessionStore, private readonly scope: FileScope, private readonly token: string,
    private readonly emit: (approval: Approval) => void, private readonly timeoutMs = 120_000) {}

  async request(input: Pick<Approval, "runId" | "kind" | "subject" | "binding" | "counter" | "requestedLimit" | "maximum">, signal?: AbortSignal): Promise<Approval> {
    signal?.throwIfAborted();
    // 批准后、运行额度更新前也可能退出；恢复时使用已经保存的同一次额度授权。
    if (input.kind === "budget") {
      const prior = (await this.store.approvals(this.scope)).find(record => record.kind === "budget" && record.runId === input.runId
        && record.binding === input.binding && record.status === "approved" && record.counter === input.counter
        && (record.grantedLimit ?? 0) >= (input.requestedLimit ?? 0)
        && (input.maximum === undefined || (record.grantedLimit ?? Infinity) <= input.maximum));
      if (prior) return prior;
    }
    const record: Approval = { ...input, id: randomUUID(), status: "pending", createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + this.timeoutMs).toISOString() };
    await this.store.approval(this.scope, this.token, record);
    this.emit(structuredClone(record));
    try {
      while (true) {
        if (signal?.aborted) {
          const cancelled = await this.store.decide(this.scope, record.id, "cancelled");
          return cancelled ?? { ...record, status: "cancelled" };
        }
        if (Date.now() >= Date.parse(record.expiresAt)) {
          const expired = await this.store.decide(this.scope, record.id, "expired");
          return expired ?? { ...record, status: "expired" };
        }
        const current = await this.store.getApproval(this.scope, record.id);
        if (current && current.status !== "pending") return current;
        await new Promise<void>(resolve => {
          const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); this.waiting.delete(record.id); resolve(); };
          const timer = setTimeout(done, Math.min(500, Math.max(1, Date.parse(record.expiresAt) - Date.now())));
          this.waiting.set(record.id, done); signal?.addEventListener("abort", done, { once: true });
          if (signal?.aborted) done();
        });
      }
    } finally {
      this.waiting.delete(record.id);
      const current = await this.store.getApproval(this.scope, record.id).catch(() => undefined);
      if (current) this.emit(current);
    }
  }
  async decide(id: string, approved: boolean, grantedLimit?: number) {
    const result = await this.store.decide(this.scope, id, approved ? "approved" : "rejected", grantedLimit);
    if (!result) throw new SessionError("APPROVAL_NOT_PENDING", "审批不存在、已经处理或不属于当前会话。");
    this.waiting.get(id)?.(); return result;
  }
}
