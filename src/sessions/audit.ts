import { randomUUID } from "node:crypto";
import PQueue from "p-queue";
import type { AuditRecord } from "./types.js";

/** 日志采用有限大小的值快照；凭据、完整代码及大正文不进入审计记录。 */
export function auditValue(value: unknown, secrets: readonly string[] = [], depth = 0): unknown {
  if (depth > 6) return "[depth limit]";
  if (typeof value === "string") {
    let text = value;
    for (const secret of secrets) if (secret) text = text.replaceAll(secret, "[redacted]");
    return text.replace(/(Bearer\s+)[^\s"']+/gi, "$1[redacted]").replace(/([?&](?:key|api_key|token|access_token|signature)=)[^&#\s]+/gi, "$1[redacted]").slice(0, 4000);
  }
  if (Array.isArray(value)) return value.slice(0, 30).map(item => auditValue(item, secrets, depth + 1));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).slice(0, 40).map(([key, item]) => [key,
    /authorization|cookie|password|secret|api.?key|encrypted|^code$|^thinking$|^data$/i.test(key) ? "[redacted]" : auditValue(item, secrets, depth + 1)]));
  return value;
}

export class AuditWriter {
  private readonly queue = new PQueue({ concurrency: 1 });
  private readonly records: AuditRecord[] = [];
  private inFlight: AuditRecord[] = [];
  private sequence = 0;
  private gap?: { first: number; last: number };
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private failures = 0;
  constructor(private readonly write: (records: AuditRecord[]) => Promise<void>, private readonly notice: (text?: string) => void,
    private readonly options: { capacity?: number; retryMs?: number; secrets?: readonly string[] } = {}) {
    if (!Number.isSafeInteger(options.capacity ?? 1000) || (options.capacity ?? 1000) < 1) throw new Error("审计队列容量必须为正整数。");
  }

  enqueue(type: string, data: unknown, runId?: string) {
    if (this.closed) return;
    const record: AuditRecord = { id: randomUUID(), runId, sequence: ++this.sequence, type, at: new Date().toISOString(), data: auditValue(data, this.options.secrets) };
    if (this.records.length + this.inFlight.length >= (this.options.capacity ?? 1000)) {
      const removed = this.records.shift() ?? record;
      this.gap = { first: this.gap?.first ?? removed.sequence, last: removed.sequence };
      this.notice("审计待写队列已满，部分记录缺失；研究工具仍可使用。");
      if (removed === record) return;
    }
    this.records.push(record);
    this.schedule();
  }
  private schedule() {
    if (this.timer || this.queue.size || this.queue.pending || (!this.records.length && !this.inFlight.length && !this.gap)) return;
    // 回调只安排后台任务。写入失败有明确处理，不产生未处理的 Promise。
    void this.queue.add(async () => {
      await new Promise<void>(resolve => setImmediate(resolve));
      if (!this.inFlight.length) this.inFlight = this.records.splice(0, 100);
      const batch = this.inFlight, gap = this.gap;
      const gapRecord: AuditRecord[] = gap ? [{ id: randomUUID(), sequence: gap.last, type: "audit_gap", at: new Date().toISOString(), data: gap }] : [];
      try {
        await this.write([...gapRecord, ...batch]);
        this.inFlight = [];
        if (this.gap === gap) this.gap = undefined;
        this.failures = 0; this.notice(undefined);
      } catch {
        this.failures++;
        this.notice("审计记录暂时无法保存，后台正在重试；研究工具仍可使用。");
      }
    }).catch(() => { this.notice("审计后台发生异常；研究工具仍可使用。"); }).finally(() => {
      if ((!this.records.length && !this.inFlight.length && !this.gap) || this.closed) return;
      this.timer = setTimeout(() => { this.timer = undefined; this.schedule(); }, this.failures ? Math.min(30_000, (this.options.retryMs ?? 1000) * 2 ** Math.min(this.failures - 1, 5)) : 0);
      this.timer.unref();
    });
  }
  async flush(timeoutMs = 5000): Promise<boolean> {
    const until = Date.now() + timeoutMs;
    while ((this.records.length || this.inFlight.length || this.gap) && Date.now() < until) {
      if (this.timer && !this.failures) { clearTimeout(this.timer); this.timer = undefined; }
      this.schedule();
      await Promise.race([this.queue.onIdle(), new Promise<void>(resolve => setTimeout(resolve, Math.min(50, Math.max(1, until - Date.now()))))]);
      if (this.records.length || this.inFlight.length || this.gap) await new Promise<void>(resolve => setTimeout(resolve, 10));
    }
    return this.records.length === 0 && this.inFlight.length === 0 && !this.gap;
  }
  async close(timeoutMs = 5000) {
    const flushed = await this.flush(timeoutMs); this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    if (!flushed) this.notice("关闭时仍有审计记录未保存，已标记本次记录不完整。");
    return flushed;
  }
}
