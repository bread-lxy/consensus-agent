import type { DiscussionReply, DiscussionState } from "@consensus/web-contracts";
import { WebError } from "./errors.js";
import type { WebRequest } from "./store.js";

const conflict = () => new WebError("DISCUSSION_CONFLICT", "讨论已更新，请重新读取当前研究后再提交。", 409);
const invalid = (message: string) => new WebError("INVALID_DISCUSSION_REPLY", message, 400);

/** 用户确认必须针对服务端保存的同一份提案。自由文字不能替代确认动作。 */
export function prepareDiscussion(request: WebRequest, current?: DiscussionState, reply?: DiscussionReply) {
  if (!current || current.phase === "complete") {
    if (reply) throw conflict();
    return;
  }
  const pending = current.pending;
  if (pending && !reply) throw new WebError("DISCUSSION_WAITING", "请在当前讨论中确认方向或提出修改。", 409);
  if (request.kind === "compact") return;
  const state = structuredClone(current);
  request.expectedVersion = state.version++;
  request.discussion = state;
  if (!reply) return;
  if (!pending || reply.id !== pending.id || reply.version !== pending.version) throw conflict();
  if (reply.action === "finish" && pending.kind !== "focus") throw invalid("确认研究方向后才能选择按已有证据完成。");
  if (reply.plan && pending.kind !== "scope") throw invalid("当前讨论不接受计划修改。");
  const choices = reply.selected.map(id => pending.options.find(option => option.id === id));
  if (choices.some(item => !item) || new Set(reply.selected).size !== choices.length || (pending.kind === "scope" && choices.length > 1)) {
    throw invalid("请选择当前讨论中有效的方向。");
  }
  if (reply.action === "revise" && !choices.length && !reply.comment) throw invalid("请说明需要讨论或修改的内容。");
  if (reply.action === "confirm" && !choices.length && !reply.comment) throw invalid("请选择方向或填写自己的要求。");
  const lines = [
    reply.action === "revise" ? "请解释所选方向，结合我的意见继续讨论并更新方案，暂不进入下一环节。" :
      reply.action === "finish" ? "按现有证据完成研究，不再检索和计算。" :
      pending.kind === "scope" ? (reply.plan ? "我确认以下研究方向与计划。" : "我确认以下研究方向，不采用之前提议的计划。") : "我选择以下验证方向。",
    ...choices.map(item => item!.label), reply.comment,
  ];
  const plan = reply.plan;
  if (plan && pending.kind === "scope") lines.push(plan.title, "目标：" + plan.objective, "范围：" + plan.scope,
    ...plan.steps.map((step, i) => (i + 1) + ". " + step.title + "：" + step.description),
    "交付：" + plan.deliverables.join("、"), plan.constraints.length ? "约束：" + plan.constraints.join("、") : "");
  const text = lines.filter(Boolean).join("\n");
  if (text.length > 24000) throw invalid("请将计划和回复缩短到 24000 字符以内。");
  delete state.pending;
  if (reply.action !== "revise") {
    if (pending.kind === "scope") { state.scope = text; state.phase = "evidence"; }
    else { state.focus = text; state.phase = "verify"; state.finish = reply.action === "finish"; }
  }
  return text;
}

/** 结束网络请求与完成整项研究分别记录，等待讨论时没有后台模型任务。 */
export function settleDiscussion(request: WebRequest, active: DiscussionState, restore?: DiscussionState["pending"]) {
  const state = structuredClone(active);
  request.expectedVersion = state.version++;
  if (request.status !== "completed") {
    if (restore) state.pending = { ...restore, version: state.version };
    else delete state.pending;
  } else if (state.phase === "verify") state.phase = "complete";
  request.discussion = state;
}
