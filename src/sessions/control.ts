import { createHash } from "node:crypto";
import PQueue from "p-queue";
import type { ToolRequest, ToolDecision } from "../extensions/execution-policy.js";
import { ModelError } from "../models/errors.js";
import type { Approvals } from "./approvals.js";
import { SessionError, type Counter, type RunState } from "./types.js";

export type PolicyDecision = { action: "allow" } | { action: "deny" | "approve"; reason: string };
export type ToolPolicy = (request: ToolRequest) => PolicyDecision;
const counterNames: Record<Counter, string> = { modelRequests: "模型请求", toolCalls: "工具调用", calculations: "Python 计算" };
export class RunControl {
  private readonly queue = new PQueue({ concurrency: 1 });
  private readonly rejected = new Set<string>();
  private recoveryApproved?: boolean;
  constructor(readonly state: RunState, private readonly approvals: Approvals, private readonly persist: () => Promise<void>,
    private readonly policy: ToolPolicy = () => ({ action: "allow" }), private readonly recoveryBinding?: string,
    private readonly onRecoveryApproved?: () => void) {}

  private async consume(counters: Counter[], signal?: AbortSignal): Promise<ToolDecision> {
    signal?.throwIfAborted();
    // 所有上限先检查完成，避免计算被拒绝时已经扣除工具额度。
    for (const counter of counters) {
      const hard = this.state.hardLimits[counter];
      if (hard !== undefined && this.state.used[counter] + 1 > hard) return { block: true, reason: `${counterNames[counter]}已达到服务端上限，请使用已有结果完成回答。` };
    }
    for (const counter of counters) {
      const next = this.state.used[counter] + 1, limit = this.state.limits[counter], hard = this.state.hardLimits[counter];
      if (limit === undefined || next <= limit) continue;
      if (this.rejected.has(counter)) return { block: true, reason: `${counterNames[counter]}的新增额度未获批准，请使用已有结果。` };
      const requestedLimit = Math.min(hard ?? Number.MAX_SAFE_INTEGER, Math.max(next, limit * 2));
      const approval = await this.approvals.request({ runId: this.state.id, kind: "budget", subject: `${counterNames[counter]}需要增加授权额度`, binding: `${this.state.id}:${counter}:${limit}`, counter, requestedLimit, maximum: hard }, signal);
      if (approval.status !== "approved") { this.rejected.add(counter); return { block: true, reason: `${counterNames[counter]}新增额度${approval.status === "expired" ? "确认超时" : "未获批准"}，请使用已有结果。` }; }
      this.state.limits[counter] = approval.grantedLimit!;
    }
    signal?.throwIfAborted();
    const previous = this.state.used;
    this.state.used = { ...previous };
    for (const counter of counters) this.state.used[counter]++;
    // 有预算时，一次确认本次操作的全部计数；无预算统计随运行结束保存。
    if (counters.some(counter => this.state.limits[counter] !== undefined || this.state.hardLimits[counter] !== undefined)) {
      try { await this.persist(); }
      catch (error) { this.state.used = previous; throw error; }
    }
    return {};
  }
  authorize(request: ToolRequest, signal?: AbortSignal): Promise<ToolDecision> {
    return this.queue.add(async () => {
      signal?.throwIfAborted();
      const decision = this.policy(request);
      if (decision.action === "deny") return { block: true, reason: decision.reason };
      if (decision.action === "approve") {
        const binding = createHash("sha256").update(JSON.stringify(request)).digest("hex");
        if (this.rejected.has(binding)) return { block: true, reason: "该操作未获得新增授权。" };
        const approval = await this.approvals.request({ runId: this.state.id, kind: "tool", subject: decision.reason, binding }, signal);
        if (approval.status !== "approved") { this.rejected.add(binding); return { block: true, reason: "该操作未获得新增授权，请调整工具调用或使用已有材料。" }; }
      }
      if (request.toolName === "run_python" && this.recoveryBinding) {
        if (this.recoveryApproved === undefined) {
          const approval = await this.approvals.request({ runId: this.state.id, kind: "recovery", subject: "上次中断后有计算结果无法确认，继续计算可能产生重复费用", binding: this.recoveryBinding }, signal);
          this.recoveryApproved = approval.status === "approved";
          if (this.recoveryApproved) this.onRecoveryApproved?.();
        }
        if (!this.recoveryApproved) return { block: true, reason: "尚未获得重新计算的确认，请使用已恢复材料继续研究。" };
      }
      return this.consume(request.toolName === "run_python" ? ["toolCalls", "calculations"] : ["toolCalls"], signal);
    }, { signal }).then(result => result ?? { block: true, reason: "操作已取消。" });
  }
  async modelRequest(signal?: AbortSignal) {
    const decision = await this.queue.add(() => this.consume(["modelRequests"], signal), { signal });
    if (decision?.block) throw new ModelError("RUN_BUDGET_EXCEEDED", decision.reason!);
  }
}

export function validateLimits(limits: RunState["limits"]) {
  for (const [name, value] of Object.entries(limits)) {
    if (!["modelRequests", "toolCalls", "calculations", "maxDurationMs"].includes(name) || !Number.isSafeInteger(value) || value < 1 || (name === "maxDurationMs" && value > 2_147_483_647)) throw new SessionError("RUN_LIMIT_INVALID", "运行额度必须为正整数，单次时限不得超过 24 天。");
  }
  return { ...limits };
}
