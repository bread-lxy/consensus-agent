import { useMutation } from "@tanstack/react-query";
import { z } from "zod";
import type { DiscussionReply, PendingDiscussion } from "@consensus/web-client";
import { ResultPlanSchema } from "@consensus/web-client";
import { useStoredDraft, useSubmissionId, PlanDraftSchema } from "./collaboration-drafts";
import { PlanEditor } from "./CollaborationControls";
import { ErrorNotice, Markdown } from "./components";
import { messageOf } from "./model";

const DraftSchema = z.object({ selected: z.array(z.string()), comment: z.string(), collapsed: z.boolean(), usePlan: z.boolean(), plan: PlanDraftSchema.shape.content.optional() });
export function DiscussionPanel({ sessionId, pending, submit, openMaterial, sending = false }: {
  sessionId: string; pending: PendingDiscussion; submit: (value: DiscussionReply, requestId: string) => Promise<void>; openMaterial: (id: string, line?: number) => void; sending?: boolean;
}) {
  // 编号和版本都进入草稿键，刷新后保留编辑，新提案不会沿用旧选项。
  const key = `discussion:${sessionId}:${pending.id}:${pending.version}`;
  const [draft, setDraft] = useStoredDraft(key, { selected: [], comment: "", collapsed: false, usePlan: Boolean(pending.plan), plan: pending.plan }, DraftSchema);
  const requestId = useSubmissionId(`${key}:submission`);
  const selected = draft.selected.filter(id => pending.options.some(option => option.id === id));
  const action = useMutation({ mutationFn: async (kind: DiscussionReply["action"]) => {
    const reply: DiscussionReply = { id: pending.id, version: pending.version, action: kind, selected, comment: draft.comment.trim() || undefined,
      ...(draft.usePlan && draft.plan ? { plan: ResultPlanSchema.parse(draft.plan) } : {}) };
    await submit(reply, requestId(JSON.stringify(reply)));
  } });
  const choose = (id: string) => setDraft({ ...draft, selected: pending.kind === "scope" ? [id] : selected.includes(id) ? selected.filter(value => value !== id) : [...selected, id] });
  const heading = pending.kind === "scope" ? "第一轮讨论：确定研究方向" : "第二轮讨论：选择验证重点";
  return <section className={`discussion-panel${draft.collapsed ? " is-collapsed" : ""}`} aria-label={heading}>
    <header className="discussion-header"><div><span className="eyebrow">等待你的回复</span><h2>{heading}</h2></div><button type="button" className="text-button" aria-expanded={!draft.collapsed} onClick={() => setDraft({ ...draft, collapsed: !draft.collapsed })}>{draft.collapsed ? "展开讨论" : "折叠讨论"}</button></header>
    {draft.collapsed ? <p className="muted">研究已暂停在当前讨论处。展开后可以选择、补充或修改方向。</p> : <><div className="discussion-body">
      <Markdown text={pending.summary} sessionId={sessionId} openMaterial={openMaterial} />
      <fieldset className="discussion-options" disabled={sending || action.isPending}><legend>{pending.kind === "scope" ? "选择一个方向，也可以只填写自己的要求" : "选择需要继续验证的方向，可选择多项或自行补充"}</legend>
        {pending.options.map(option => <div className="discussion-option" key={option.id}><label><input type={pending.kind === "scope" ? "radio" : "checkbox"} name={`discussion-${pending.id}`} value={option.id} checked={selected.includes(option.id)} onChange={() => choose(option.id)} /><span><strong>{option.label}</strong>{option.recommended && <span className="discussion-recommended">建议方向</span>}<small>{option.description}</small></span></label>{option.evidenceIds.length > 0 && <div className="pi-actions">{option.evidenceIds.map(id => <button type="button" className="text-button" key={id} onClick={() => openMaterial(id)}>查看依据 {id}</button>)}</div>}</div>)}
      </fieldset>
      <label className="field">你的补充或修改<textarea value={draft.comment} maxLength={12000} rows={3} disabled={sending || action.isPending} placeholder="可以提出不同方向、补充范围，或继续讨论尚未明确的问题" onChange={event => setDraft({ ...draft, comment: event.target.value })} /></label>
      {pending.plan && draft.plan && <><label className="pi-checkbox"><input type="checkbox" checked={draft.usePlan} disabled={sending || action.isPending} onChange={event => setDraft({ ...draft, usePlan: event.target.checked })} />采用以下研究计划（可以编辑）</label><PlanEditor plan={{ ...pending.plan, id: pending.id, version: pending.version, taskId: sessionId }} content={draft.plan} onContentChange={plan => setDraft({ ...draft, plan })} editorOnly submit={async () => {}} requestRevision={() => {}} /></>}
      {action.isError && <ErrorNotice message={action.error instanceof Error && action.error.name === "ZodError" ? "请完整填写研究计划，或取消采用该计划。" : messageOf(action.error)} />}
    </div><footer className="pi-actions discussion-actions"><button className="button button-primary" type="button" disabled={sending || action.isPending || (!selected.length && !draft.comment.trim())} onClick={() => action.mutate("confirm")}>{action.isPending ? "正在发送…" : pending.kind === "scope" ? "确认方向，继续研究" : "确认重点，继续验证"}</button><button className="button" type="button" disabled={sending || action.isPending || (!selected.length && !draft.comment.trim())} onClick={() => action.mutate("revise")}>继续讨论</button>{pending.kind === "focus" && <button className="text-button" type="button" disabled={sending || action.isPending} onClick={() => action.mutate("finish")}>依据现有材料完成研究</button>}</footer>
      <p className="field-hint">回复前研究保持等待；草稿自动保存在当前浏览器。</p>
    </>}
  </section>;
}
