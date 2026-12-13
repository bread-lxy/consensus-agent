import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { QueuedInput, ResearchInput } from "@consensus/web-contracts";
import type { FileScope } from "../research/file-store.js";
import type { WebStore } from "./store.js";
import { WebError } from "./errors.js";

/** 只保存用户输入及投递状态，研究循环和插入时机交给 Pi。 */
export class WebInputs {
  private writes: Promise<void> = Promise.resolve();
  private edits: Promise<unknown> = Promise.resolve();
  private closed = false;
  private firstInputId?: string;
  constructor(private readonly scope: FileScope, readonly values: QueuedInput[], private readonly store: WebStore,
    private readonly session: AgentSession, private readonly runId: () => string | undefined, private readonly warn: () => void,
    private readonly operation?: { requestId: string; kind: string; active: () => boolean }) {}
  private save() {
    const snapshot = structuredClone(this.values);
    const task = this.writes.catch(() => {}).then(() => this.store.saveInputs(this.scope, snapshot));
    this.writes = task; void task.catch(this.warn); return task;
  }
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.edits.catch(() => {}).then(work); this.edits = next; return next;
  }
  private waitingForCompaction() { return this.operation?.kind === "compact" && this.operation.active(); }
  private available() {
    if (this.closed || (!this.waitingForCompaction() && !this.runId())) throw new WebError("RUN_NOT_ACTIVE", "当前处理已结束，请重新发送消息。", 409);
  }
  add(input: ResearchInput) {
    return this.serial(async () => {
      const previous = this.values.find(value => value.requestId === input.requestId);
      if (previous) {
        if (previous.message !== input.message || (previous.originalPriority ?? previous.priority) !== input.priority) throw new WebError("REQUEST_CONFLICT", "该请求编号已用于其他消息。", 409);
        return structuredClone(previous);
      }
      this.available();
      if (this.values.filter(v => v.status === "queued").length >= 16 || this.values.length >= 1000 ||
          this.values.reduce((sum, v) => sum + v.message.length, input.message.length) > 2_000_000) {
        throw new WebError("INPUT_CAPACITY", "待处理消息或会话输入记录已达到上限，请处理现有消息后新建关联研究。", 409);
      }
      const value: QueuedInput = { ...input, originalPriority: input.priority, ...(this.waitingForCompaction() ? { operationRequestId: this.operation!.requestId } : { runId: this.runId()! }), createdAt: new Date().toISOString(), status: "queued" };
      this.values.push(value);
      // 先确认保存，再调用 SDK；服务中断时保留未投递文本，不自动重复执行。
      try {
        await this.save(); this.available();
        const result = this.waitingForCompaction() ? "queued" : await this.session[input.priority](input.message, undefined, { source: "rpc" });
        if (result !== "queued") throw new WebError("INPUT_NOT_QUEUED", "消息未进入研究队列，请检查后重新发送。", 409);
      } catch (error) { value.status = "interrupted"; await this.save(); throw error; }
      return structuredClone(value);
    });
  }
  change(requestId: string, action: "cancel" | "promote") {
    return this.serial(async () => {
      const value = this.values.find(v => v.requestId === requestId);
      if (!value) throw new WebError("INPUT_NOT_FOUND", "消息不存在。", 404);
      if (action === "cancel" && value.status === "cancelled") return structuredClone(value);
      this.available();
      if (value.status !== "queued") throw new WebError("INPUT_ALREADY_DELIVERED", "消息已经投递或结束，无法修改。", 409);
      if (this.waitingForCompaction() && value.operationRequestId === this.operation!.requestId && !value.runId) {
        if (action === "cancel") value.status = "cancelled"; else value.priority = "steer";
        await this.save(); return structuredClone(value);
      }
      const pending = this.session[value.priority === "steer" ? "getSteeringMessages" : "getFollowUpMessages"]();
      if (!pending.includes(value.message)) throw new WebError("INPUT_ALREADY_DELIVERED", "消息正在进入研究对话，无法修改。", 409);
      // SDK 公开接口只提供整队清空。同步取出队列，再按原顺序恢复其余消息。
      const queues = this.session.clearQueue();
      const group = value.priority === "steer" ? queues.steering : queues.followUp;
      group.splice(group.indexOf(value.message), 1);
      if (action === "cancel") value.status = "cancelled";
      else { value.priority = "steer"; queues.steering.push(value.message); }
      await Promise.all([...queues.steering.map(text => this.session.steer(text)), ...queues.followUp.map(text => this.session.followUp(text))]);
      await this.save(); return structuredClone(value);
    });
  }
  observe(event: AgentSessionEvent) {
    if (event.type !== "message_start" || event.message.role !== "user") return;
    const content = event.message.content;
    const text = typeof content === "string" ? content : content.filter(v => v.type === "text").map(v => v.text).join("\n");
    const matches = this.values.filter(v => v.status === "queued" && v.message === text);
    const value = matches.find(v => v.requestId === this.firstInputId) ?? matches.find(v => v.priority === "steer") ?? matches[0];
    if (value?.requestId === this.firstInputId) this.firstInputId = undefined;
    if (value) { value.status = "delivered"; void this.save().catch(() => {}); }
  }
  /** 压缩后的第一条由 prompt 提交，其他消息仍由 Pi 的原生队列安排时机。 */
  async prepareHandoff(ids: string[], firstId: string) {
    this.firstInputId = firstId;
    for (const id of ids) {
      const value = this.values.find(item => item.requestId === id && item.status === "queued");
      if (!value) throw new WebError("INPUT_NOT_QUEUED", "待发消息状态已变化，请检查后重新发送。", 409);
      if (id !== firstId && await this.session[value.priority](value.message, undefined, { source: "rpc" }) !== "queued") {
        throw new WebError("INPUT_NOT_QUEUED", "消息未进入研究队列，请检查后重新发送。", 409);
      }
    }
  }
  async bindRun(ids: string[], runId: string) {
    for (const value of this.values) if (ids.includes(value.requestId)) value.runId = runId;
    await this.save();
  }
  async interrupt(ids: string[]) {
    for (const value of this.values) if (ids.includes(value.requestId) && value.status === "queued") value.status = "interrupted";
    await this.save();
  }
  async close(preserveCompactionInputs = false): Promise<QueuedInput[]> {
    // 先关闭接收入口，再等待已接受的编辑，交接不能遗漏已经确认保存的消息。
    this.closed = true; await this.edits.catch(() => {});
    const pending = preserveCompactionInputs ? this.values.filter(value => value.status === "queued" &&
      value.operationRequestId === this.operation?.requestId && !value.runId) : [];
    for (const value of this.values) if (value.status === "queued" && !pending.includes(value)) value.status = "interrupted";
    this.session.clearQueue(); await this.save();
    return structuredClone(pending);
  }
}
