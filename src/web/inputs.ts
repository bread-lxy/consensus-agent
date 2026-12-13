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
  constructor(private readonly scope: FileScope, readonly values: QueuedInput[], private readonly store: WebStore,
    private readonly session: AgentSession, private readonly runId: () => string | undefined, private readonly warn: () => void) {}
  private save() {
    const snapshot = structuredClone(this.values);
    const task = this.writes.catch(() => {}).then(() => this.store.saveInputs(this.scope, snapshot));
    this.writes = task; void task.catch(this.warn); return task;
  }
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.edits.catch(() => {}).then(work); this.edits = next; return next;
  }
  private available() {
    if (this.closed || !this.runId()) throw new WebError("RUN_NOT_ACTIVE", "当前处理已结束，请重新发送消息。", 409);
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
      const value: QueuedInput = { ...input, originalPriority: input.priority, runId: this.runId()!, createdAt: new Date().toISOString(), status: "queued" };
      this.values.push(value);
      // 先确认保存，再调用 SDK；服务中断时保留未投递文本，不自动重复执行。
      try {
        await this.save(); this.available();
        const result = await this.session[input.priority](input.message);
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
    const value = matches.find(v => v.priority === "steer") ?? matches[0];
    if (value) { value.status = "delivered"; void this.save().catch(() => {}); }
  }
  async close() {
    this.closed = true; await this.edits.catch(() => {});
    for (const value of this.values) if (value.status === "queued") value.status = "interrupted";
    this.session.clearQueue(); await this.save();
  }
}
