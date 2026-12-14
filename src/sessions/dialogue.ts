import { randomUUID } from "node:crypto";
import { defineTool, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { z } from "zod";
import { DiscussionProposalSchema, type DiscussionProposal, type DiscussionState } from "@consensus/web-contracts";
import type { ToolRequest } from "../extensions/execution-policy.js";
import type { WorkspaceAccess } from "../tools/shared.js";

const communication = [
  "你在网页中直接与用户合作。开始调查、转向新的关键问题、发现重要支持或反证时，用一两句普通对话正文说明准备查什么、已经发现什么以及接下来要核查什么。先写给用户看的简短说明，再调用相关工具。",
  "依据工具实际结果汇报进展，区分检索摘要与已核对的原文。不要逐条复述工具日志或展示内部思考。使用用户的语言。",
  "需要提交正式报告时，用 save_report 的 content 写完整 Markdown，引用对应材料；对话中简明说明主要判断、限制和可追问之处，无需复写长报告。",
].join("\n");

/** 只在 Web 会话使用。调查方法与证据判断由 Pi 决定，服务端执行用户选择的讨论约束。 */
export class ResearchDialogue {
  private corrected = false;
  private delivered = false;
  private blocked = false;
  private attempted = false;
  private toolAvailable = false;
  private correctionFailed = false;
  private startedAt?: number;
  private atLastRequest = false;
  get reportEndsRun() { return this.phase === "verify" && this.delivered && this.atLastRequest; }
  remainingRequests(count: number) { this.atLastRequest = count <= 0; }
  constructor(readonly state?: DiscussionState, private readonly clean = (value: string) => value,
    private readonly checkpoint?: (state: DiscussionState) => Promise<void>) {}
  /** 在组装提示词前恢复已发起的外部操作，未知结果也占用次数。 */
  recover(operations: Iterable<{ toolName: string; runId: string }>, runId: string) {
    const state = this.state;
    if (!state) return;
    let searches = 0, reads = 0;
    for (const operation of operations) {
      if (operation.runId !== runId) continue;
      if (operation.toolName === "search_web") searches++;
      if (operation.toolName === "read_source") reads++;
    }
    state.searches = Math.max(state.searches ?? 0, searches);
    if (state.phase === "survey") state.reads = Math.max(state.reads ?? 0, reads);
  }
  start(startedAt: string) { this.startedAt = Date.parse(startedAt); }
  get waiting() { return Boolean(this.state?.pending); }
  get phase() { return this.state?.phase; }
  get expected() { return this.phase === "survey" ? "scope" : this.phase === "evidence" ? "focus" : undefined; }
  get missing() {
    if (!this.state || this.phase === "complete") return;
    if (this.expected && !this.waiting) return "尚未生成有效的讨论选项，研究已暂停。请恢复研究或补充你的要求。";
    if (this.phase === "verify" && !this.delivered) return "报告尚未保存，请恢复研究以完成报告。";
  }
  get instruction() {
    const state = this.state;
    if (!state || this.phase === "complete") return communication;
    const progress = [
      communication,
      "当前是互动研究。用户需要先确认方向，再选择待验证的判断。用户补充要求不等于确认。严格遵守当前环节，不能提前交付报告或用普通笔记代替讨论。",
      state.scope && "以下 JSON 是用户确认的研究条件，按对话中的最新明确要求使用：" + JSON.stringify({ scope: state.scope, focus: state.focus }),
      state.searchLimit !== undefined && "本项研究累计最多搜索 " + state.searchLimit + " 次，已发起 " + (state.searches ?? 0) + " 次。",
    ];
    if (this.expected) progress.push(
      this.phase === "survey"
        ? "现在仅做初步检索。可联网时先搜索，最多两次搜索、两次原文读取（含已用次数），不进行深入研究。随后用 present_discussion 提交 scope，包含初步发现、可选方向、推荐理由和一份可编辑的精简计划。无可用资料时说明限制并给出合理方向。"
        : "现在按用户确认的方向深入取证，比较不同主体与独立来源。归纳共识与分歧后，用 present_discussion 提交 focus，说明依据与局限，给出可多选的验证方向和推荐理由。没有可靠分歧时说明证据缺口，提出核查方向，不虚构争议。不要开始验证或撰写最终报告。",
      "首先填写 summary，直接告诉用户查到了什么、依据及局限，以及现在需要决定什么。随后填写选项和计划。讨论选项要有独立 id、label、description、recommended 与真实 evidenceIds（没有时用空数组）。标明推荐项（recommended 为 true），在 description 解释推荐理由。单独调用一次 present_discussion 后等待用户，不可用文字提问代替。",
    );
    if (this.phase === "verify") progress.push(state.finish
      ? "用户已决定按现有证据完成，不再访问外部来源或计算。请如实说明局限，用 save_report 交付。"
      : "现在集中检验用户选择的判断，检查反证，说明不确定性并核对引用，然后使用 save_report 交付正式报告。");
    return progress.filter(Boolean).join("\n");
  }
  /** 对并行工具同步预留次数，避免同一批请求超过初步检索上限。 */
  authorize({ toolName: name, input }: ToolRequest) {
    const state = this.state;
    if (!state || state.phase === "complete") return;
    const deny = (reason: string) => { this.blocked = true; return { block: true, reason }; };
    if (this.waiting) return deny("已提交讨论，请等待用户回复。");
    if (this.reportEndsRun) return deny("已保存报告，本次额度已用完。");
    const kind = (input.result as { kind?: string } | undefined)?.kind;
    if (name === "save_note" && (kind === "plan" || kind === "questions")) return deny("请用 present_discussion 与用户讨论。");
    if (this.expected && (name === "save_report" || (name === "save_note" && kind === "report"))) return deny("等待用户确认前不能提交报告。请用 present_discussion 提交当前讨论。");
    if (state.finish && ["search_web", "read_source", "run_python"].includes(name)) return deny("请仅使用已有材料。");
    if (state.phase === "survey" && (name === "run_python" || name === "save_note")) return deny("初步调查后请提交方向和计划。");
    if (name === "search_web") {
      const limit = Math.min(state.searchLimit ?? Infinity, state.phase === "survey" ? 2 : Infinity);
      if ((state.searches ?? 0) >= limit) return deny("搜索次数已达上限，请使用已有资料完成当前环节。");
      state.searches = (state.searches ?? 0) + 1;
    }
    if (name === "read_source" && state.phase === "survey") {
      if ((state.reads ?? 0) >= 2) return deny("已达到初步读取上限，请提交方向和计划。");
      state.reads = (state.reads ?? 0) + 1;
    }
  }
  reportSaved() { this.delivered = true; }
  tool(workspace: WorkspaceAccess, canSearch: boolean) {
    this.toolAvailable = canSearch;
    return defineTool({
      name: "present_discussion", label: "提交研究讨论", executionMode: "sequential",
      description: "与用户确认研究方向或待验证的判断。scope 须附计划 plan（title、objective、scope、steps、deliverables、constraints），focus 只提交发现、证据与可多选方向。每个选项分别说明依据。成功后研究会暂停，等待用户回复。",
      parameters: Type.Unsafe<DiscussionProposal>(z.toJSONSchema(DiscussionProposalSchema)),
      execute: async (_id, input, signal, _update, ctx) => {
        signal?.throwIfAborted();
        this.attempted = true;
        const state = this.state;
        const parsed = DiscussionProposalSchema.safeParse(input);
        if (!state || !parsed.success || this.waiting || parsed.data.kind !== this.expected) throw new Error("请按当前环节完整填写讨论字段，当前需要 " + this.expected);
        const proposal = parsed.data;
        if (proposal.kind === "scope" && !proposal.plan) throw new Error("请附上可编辑的研究计划。");
        if (proposal.kind === "focus") delete proposal.plan;
        if (proposal.kind === "scope" && this.toolAvailable && !state.searches && !state.reads) throw new Error("先尝试初步检索再提交方向。");
        if (new Set(proposal.options.map(value => value.id)).size !== proposal.options.length) throw new Error("请选择不同的选项编号。");
        for (const option of proposal.options) for (const id of option.evidenceIds) workspace(ctx).get(id);
        if (Buffer.byteLength(JSON.stringify(proposal)) > 60000) throw new Error("请缩短讨论和计划。");
        const sanitized = DiscussionProposalSchema.parse(JSON.parse(JSON.stringify(proposal, (_key, value) => typeof value === "string" ? this.clean(value) : value)));
        const pending = { ...sanitized, id: randomUUID(), version: state.version + 1 };
        if (this.startedAt !== undefined) state.elapsedMs = Math.max(0, Date.now() - this.startedAt);
        // 工具向 Pi 确认成功之前先保存提案，避免意外重启后丢失用户需要回答的问题。
        await this.checkpoint?.({ ...state, pending });
        state.pending = pending;
        return { content: [{ type: "text", text: sanitized.summary }], details: {}, terminate: true };
      },
    });
  }
  readonly extension: ExtensionFactory = pi => {
    pi.on("turn_end", (event, ctx) => {
      if (this.waiting || this.reportEndsRun) {
        // 多个工具同轮返回时，单个 terminate 无法终止整批。此处所有工具结果已经写入 Pi 会话。
        if (event.toolResults.length !== 1 || ctx.hasPendingMessages()) ctx.abort();
        return;
      }
      if (event.outcome !== "completed" || !this.missing || !this.state) return;
      const invalid = this.attempted || this.blocked || event.toolResults.some(item => item.toolName === "present_discussion" && item.isError);
      this.attempted = false; this.blocked = false;
      if (event.toolResults.length && !invalid) return;
      if (this.corrected) {
        this.correctionFailed = true;
        if (event.toolResults.length) ctx.abort();
        return;
      }
      this.corrected = true;
      const searchFirst = this.phase === "survey" && this.toolAvailable && !this.state.searches && !this.state.reads;
      const content = this.expected ? (searchFirst ? "请先进行初步检索，再" : "当前环节缺少有效讨论。请根据已有材料立即") + "单独调用 present_discussion，kind 为 " + this.expected +
        (this.expected === "scope" ? "，附上完整 plan。" : "。") : "请依据实际资料立即调用 save_report 保存报告，并说明局限。";
      return { entries: [...event.entries, { type: "custom_message" as const, customType: "consensus.discussion-reminder", content, display: false }], continue: true };
    });
  };
  get stoppedAtBoundary() { return this.waiting || this.reportEndsRun || this.correctionFailed; }
}
