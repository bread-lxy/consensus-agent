import { useCallback, useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams, useSearchParams } from "react-router-dom";
import { Archive, ArrowUp, FileText, RefreshCw, Square, X } from "lucide-react";
import { SessionProjection, type ApprovalView, type DiscussionReply, type WebEvent } from "@consensus/web-client";
import { client } from "./api";
import { ErrorNotice, Markdown } from "./components";
import { messageOf, statusLabels } from "./model";
import { Materials } from "./materials";
import { ResultPanel, ResearchContext } from "./results";
import { PiActivityNetwork } from "./PiActivityNetwork";
import { ResearchLayout, useMedia } from "./layout";
import { useDraft } from "./drafts";
import { ResearchInteraction } from "./ResearchInteraction";
import { ResearchDetails } from "./ResearchDetails";
import { ResearchStageBar } from "./ResearchStageBar";
import { projectPiNetwork } from "./activity-network-model";
import { projectResults } from "./result-model";
import { DeliveryLink } from "./ResearchArtifacts";
import { DiscussionPanel } from "./DiscussionPanel";
import { LiveDiscussionSummary, ResearchConversation } from "./ResearchConversation";

export function Research() { const { sessionId } = useParams(); return sessionId ? <ResearchSession key={sessionId} id={sessionId} /> : null; }
function ResearchSession({ id }: { id: string }) {
  const queries = useQueryClient(), controller = useRef<AbortController | null>(null), requestId = useRef<string | null>(null);
  const projection = useRef(new SessionProjection()), viewport = useRef<HTMLDivElement>(null), follow = useRef(true);
  const liveDiscussionId = useRef<string | null>(null);
  const lastRefresh = useRef(0), replyRequest = useRef<string | null>(null);
  const [revision, render] = useState(0), [streamBusy, setBusy] = useState(true), [error, setError] = useState(""), [unread, setUnread] = useState(false), [replyPending, setReplyPending] = useState(false);
  const [tokens, setTokens] = useState(0), [now, setNow] = useState(Date.now());
  const [draft, setDraft] = useDraft(`session:${id}`, { message: "", priority: "steer", requestId: "", fingerprint: "" });
  const draftRef = useRef(draft); draftRef.current = draft;
  const [params, setParams] = useSearchParams();
  const mobile = useMedia("screen and (max-width: 1100px)");
  const panel = params.get("panel") ?? "results";
  const showPanel = (name: string) => setParams(current => { const next = new URLSearchParams(current); next.set("panel", name); return next; });
  const openMaterial = (materialId: string | null, line = 1) => setParams(current => {
    const next = new URLSearchParams(current); next.set("panel", "materials");
    if (materialId) { next.set("material", materialId); next.set("line", String(line)); } else { next.delete("material"); next.delete("line"); } return next;
  });
  const meta = useQuery({ queryKey: ["session-metadata", id], queryFn: () => client.sessionMetadata(id), refetchInterval: query => query.state.data?.titleStatus === "pending" ? 2000 : false });
  const metadata = useMutation({ mutationFn: (input: { title?: string; archived?: boolean }) => client.updateSession(id, input), onSuccess: data => { queries.setQueryData(["session-metadata", id], data); void queries.invalidateQueries({ queryKey: ["sessions"] }); } });
  const refresh = useCallback(() => { for (const key of ["materials", "results", "inputs", "session-metadata", "research-figure", "figure-basis", "notebook"]) void queries.invalidateQueries({ queryKey: [key, id] }); void queries.invalidateQueries({ queryKey: ["sessions"] }); }, [id, queries]);
  const stream = useCallback(async (events: (signal: AbortSignal) => AsyncGenerator<WebEvent>, sentText?: string) => {
    controller.current?.abort();
    const active = new AbortController(); controller.current = active;
    setBusy(true); setError(""); setTokens(0);
    let accepted = true;
    try {
      for await (const event of events(active.signal)) {
        if (active.signal.aborted) return false;
        if (event.requestId) requestId.current = event.requestId;
        projection.current.accept(event);
        // 讨论文本使用独立预览位置；完成提交或失败时交回正式讨论状态。
        if (event.body.type === "snapshot" && event.body.data.phase === "begin" || event.body.type === "done") liveDiscussionId.current = null;
        if (event.body.type === "tool.start" || event.body.type === "tool.progress" || event.body.type === "tool.end") {
          const toolId = event.body.data.id;
          const tool = projection.current.tools.find(tool => tool.id === toolId);
          if (tool?.name === "present_discussion" && tool.status === "running" && tool.preview?.content) liveDiscussionId.current = tool.id;
          if (tool?.id === liveDiscussionId.current && (tool.status === "failed" || tool.status === "unknown")) liveDiscussionId.current = null;
        }
        if (event.body.type === "done" && event.body.data.nextRequestId) { requestId.current = event.body.data.nextRequestId; refresh(); }
        if (sentText !== undefined) {
          if (draftRef.current.message === sentText) setDraft({ ...draftRef.current, message: "", requestId: "", fingerprint: "" });
          sentText = undefined;
        }
        if (event.body.type === "error" || (event.body.type === "done" && event.body.data.error)) accepted = false;
        if (event.body.type === "usage") { const count = event.body.data.totalTokens; setTokens(value => value + count); }
        if (event.body.type === "tool.end" && !event.snapshot && Date.now() - lastRefresh.current > 2000) { lastRefresh.current = Date.now(); refresh(); }
        render(value => value + 1);
      }
    } catch (failure) { accepted = false; if (!active.signal.aborted) setError(messageOf(failure)); }
    finally { if (controller.current === active && !active.signal.aborted) { setBusy(false); refresh(); } }
    return accepted && !active.signal.aborted;
  }, [id, refresh]);
  useEffect(() => { void stream(signal => client.events(id, undefined, { signal, maxReconnects: 32 })); return () => controller.current?.abort(); }, [id, stream]);
  const results = useQuery({ queryKey: ["results", id], queryFn: () => client.results(id) });
  const retryTitle = useMutation({ mutationFn: () => client.retryTitle(id), onSuccess: refresh });
  const state = projection.current, operation = state.operation, discussion = state.discussion, pendingDiscussion = discussion?.pending;
  const liveDiscussion = !pendingDiscussion ? state.tools.find(tool => tool.id === liveDiscussionId.current && (tool.status === "running" && tool.preview?.content || tool.status === "completed" && (tool.summary?.excerpt || tool.result))) : undefined;
  const hiddenDiscussionId = liveDiscussion?.id ?? (pendingDiscussion ? state.tools.findLast(tool => tool.name === "present_discussion" && tool.status === "completed")?.id : undefined);
  const panelOpen = params.get("panel") !== "closed" && (!mobile || params.has("panel")) && ((!pendingDiscussion && !liveDiscussion) || params.has("panel"));
  // 压缩是独立操作；上一轮研究已经完成时，也可以继续保存待发消息。
  const handoff = Boolean(state.done?.nextRequestId);
  const busy = streamBusy || handoff || (operation ? operation.status === "active" : state.run?.status === "running");
  useEffect(() => { replyRequest.current = null; setReplyPending(false); }, [pendingDiscussion?.id, pendingDiscussion?.version]);
  const manualCompaction = operation?.kind === "compact" && operation.status === "active";
  const researchBusy = busy && !pendingDiscussion && operation?.kind !== "compact";
  const activeRequestId = operation?.status === "active" ? operation.requestId : state.done?.nextRequestId ?? requestId.current;
  const visibleError = error || state.error?.message || state.done?.error?.message;
  const compactStatus = { active: "正在压缩上下文", completed: "上下文压缩已完成", failed: "上下文压缩失败", cancelled: "上下文压缩已取消", interrupted: "上下文压缩已中断" };
  const operationStatus = pendingDiscussion ? pendingDiscussion.kind === "scope" ? "等待你的回复：确定研究方向" : "等待你的回复：选择验证重点" : handoff ? error ? "后续研究连接中断，请重新连接查看状态。" : "正在开始排队研究…" : operation?.kind === "compact" ? compactStatus[operation.status]
    : busy ? "正在处理" : statusLabels[operation?.status ?? state.run?.status ?? ""] ?? "可以开始研究";
  const inputs = useQuery({ queryKey: ["inputs", id], queryFn: () => client.inputs(id), refetchInterval: busy ? 2000 : false });
  useEffect(() => { if (!busy) return; const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, [busy]);
  useEffect(() => { if (!viewport.current) return; if (follow.current) viewport.current.scrollTop = viewport.current.scrollHeight; else setUnread(true); }, [revision, results.dataUpdatedAt, pendingDiscussion?.id, pendingDiscussion?.version]);
  const cancel = useMutation({ mutationFn: () => {
    const current = projection.current, operation = current.operation;
    const target = operation?.status === "active" ? operation.requestId : current.done?.nextRequestId ?? requestId.current;
    if (!target) throw new Error("当前操作尚未确认，请稍后重试。");
    // 交接前不能把旧运行编号传给新请求；新研究开始后再使用它自己的 runId。
    const runId = !current.done?.nextRequestId && operation?.kind !== "compact" && current.run?.status === "running" ? current.run.id : undefined;
    return client.cancel(id, target, runId);
  }, onError: error => setError(messageOf(error)) });
  const inputAction = useMutation({ mutationFn: (input: { id: string; action: "cancel" | "promote" }) => client.changeInput(id, input.id, input.action), onSuccess: refresh });
  const enqueue = useMutation({ mutationFn: (input: { requestId: string; message: string; priority: "steer" | "followUp" }) => client.submitInput(id, input),
    onSuccess: (_value, input) => { if (draftRef.current.message.trim() === input.message) setDraft({ ...draftRef.current, message: "", requestId: "", fingerprint: "" }); refresh(); },
    onError: error => setError(messageOf(error)) });
  const send = (text = draft.message) => {
    const message = text.trim(); if (!message || replyPending) return;
    const priority = draft.priority === "followUp" ? "followUp" : "steer", fingerprint = JSON.stringify({ message, priority, busy, discussion: pendingDiscussion && [pendingDiscussion.id, pendingDiscussion.version] });
    const current = draft.fingerprint === fingerprint && draft.requestId ? draft.requestId : crypto.randomUUID();
    setDraft({ ...draft, message: text, requestId: current, fingerprint });
    follow.current = true; setUnread(false);
    if (pendingDiscussion) {
      requestId.current = current; replyRequest.current = current; setReplyPending(true);
      void stream(signal => client.chat({ sessionId: id, requestId: current, message, discussion: { id: pendingDiscussion.id, version: pendingDiscussion.version, action: "revise", selected: [], comment: message } }, { signal, maxReconnects: 32 }), text).finally(() => { if (replyRequest.current === current) { replyRequest.current = null; setReplyPending(false); } });
      return;
    }
    if (busy) { enqueue.mutate({ requestId: current, message, priority }); return; }
    requestId.current = current;
    void stream(signal => client.chat({ sessionId: id, requestId: current, message }, { signal, maxReconnects: 32 }), text);
  };
  const quote = (text: string) => { setDraft({ ...draft, message: `${draft.message}${draft.message ? "\n\n" : ""}${text}`, requestId: "", fingerprint: "" }); if (mobile) showPanel("closed"); };
  const submitForm = async (message: string, current: string) => {
    follow.current = true; setUnread(false);
    if (busy) { await client.submitInput(id, { requestId: current, message, priority: "steer" }); refresh(); return; }
    requestId.current = current;
    if (!await stream(signal => client.chat({ sessionId: id, requestId: current, message }, { signal, maxReconnects: 32 }))) throw new Error("发送未完成，请检查对话后重试。");
  };
  const submitDiscussion = async (reply: DiscussionReply, current: string) => {
    const pending = projection.current.discussion?.pending;
    if (!pending || pending.id !== reply.id || pending.version !== reply.version) throw new Error("讨论内容已经更新，请查看最新提案后回复。");
    const labels = pending.options.filter(option => reply.selected.includes(option.id)).map(option => option.label).join("、");
    const message = (reply.action === "finish" ? "请依据现有材料完成研究。" : reply.action === "revise" ? "我想继续讨论研究方向。" : `我确认${pending.kind === "scope" ? "研究方向" : "验证重点"}：${labels || "按补充要求开展研究"}。`) + (reply.comment ? `\n${reply.comment}` : "");
    requestId.current = current; follow.current = true; setUnread(false);
    replyRequest.current = current; setReplyPending(true);
    try { if (!await stream(signal => client.chat({ sessionId: id, requestId: current, message, discussion: reply }, { signal, maxReconnects: 32 }))) throw new Error("回复未能完成，请检查最新状态后重试。草稿已保留。"); } finally { if (replyRequest.current === current) { replyRequest.current = null; setReplyPending(false); } }
  };
  const openArtifact = (target: string) => setParams(current => {
    const next = new URLSearchParams(current); next.set("panel", "results");
    if (target.startsWith("delivery:")) { next.set("result", target.slice(9)); next.set("view", "report"); } else next.set("view", target);
    return next;
  });
  const documents = results.data?.documents ?? [];
  const forms = documents.filter(document => document.result?.kind === "questions" || document.result?.kind === "plan");
  const pendingForms = forms.filter(document => !forms.some(later => later.result?.kind === document.result?.kind && documents.indexOf(later) > documents.indexOf(document)) &&
    !state.messages.some(message => message.role === "user" && message.blocks.some(block => block.text.includes(`[研究表单 ${document.id}]`))) &&
    !inputs.data?.some(input => ["queued", "delivered", "consumed"].includes(input.status) && input.message.includes(`[研究表单 ${document.id}]`)));
  const deliveries = results.data ? projectResults(results.data, meta.data?.title ?? "研究").conversation.deliveries : [];
  const network = projectPiNetwork({ sessionId: id, messages: state.messages, tools: state.tools, run: state.run, busy: researchBusy,
    waiting: Boolean(pendingDiscussion) || state.approvals.some(item => item.status === "pending"), discussion, sections: results.data?.sections, documents: results.data?.documents });
  const elapsed = researchBusy && state.run?.status === "running" ? Math.max(0, Math.floor((now - Date.parse(state.run.startedAt)) / 1000)) : null;
  return <section className="pi-research"><header className="pi-research-header"><div><span className="eyebrow">研究会话</span><h1>{meta.data?.title ?? "研究"}</h1><span className="muted" role="status">{operationStatus}{elapsed !== null ? ` · ${Math.floor(elapsed / 60)} 分 ${elapsed % 60} 秒` : ""}{tokens > 0 ? ` · 本次收到 ${tokens.toLocaleString()} Token` : ""}</span>{operation?.kind === "compact" && state.run && <span className="muted"> · 上次研究：{statusLabels[state.run.status] ?? state.run.status}</span>}</div><div className="pi-actions">
    <button className="button" onClick={() => { const title = window.prompt("研究名称", meta.data?.title ?? ""); if (title?.trim()) metadata.mutate({ title }); }}>重命名</button>
    <button className="button" disabled={metadata.isPending} onClick={() => metadata.mutate({ archived: !meta.data?.archived })}><Archive size={15} />{meta.data?.archived ? "恢复归档" : "归档"}</button><button className="button" onClick={() => showPanel("results")}><FileText size={15} />结果</button><button className="button" onClick={() => showPanel("materials")}>材料</button></div></header>
    <ResearchDetails discussionPending={Boolean(pendingDiscussion || liveDiscussion)} details={<><p>{state.messages.find(message => message.role === "user")?.blocks.filter(block => block.channel === "text").map(block => block.text).join("\n") ?? "研究问题尚未提交。"}</p>{results.data && <ResearchContext value={results.data} />}</>} />
    <ResearchStageBar statuses={network.stageStatuses} openArtifact={openArtifact} />
    {(meta.isError || metadata.isError) && <ErrorNotice message={messageOf(meta.error ?? metadata.error)} />}
    {meta.data?.titleStatus === "pending" && <p className="pi-notice" role="status">正在生成研究标题…</p>}
    {meta.data?.titleStatus === "failed" && <p className="pi-notice">标题生成未完成，当前显示问题摘要。<button className="text-button" disabled={retryTitle.isPending} onClick={() => retryTitle.mutate()}>重新生成标题</button></p>}
    {retryTitle.isError && <ErrorNotice message={messageOf(retryTitle.error)} />}
    <PiActivityNetwork sessionId={id} messages={state.messages} tools={state.tools} run={state.run} busy={researchBusy} waiting={Boolean(pendingDiscussion) || state.approvals.some(item => item.status === "pending")} discussion={discussion} openTool={toolId => { const element = document.getElementById(`pi-tool-${toolId}`); if (element instanceof HTMLDetailsElement) { let ancestor: HTMLElement | null = element; while (ancestor) { if (ancestor instanceof HTMLDetailsElement) ancestor.open = true; ancestor = ancestor.parentElement; } element.scrollIntoView?.({ block: "center" }); element.focus(); } }} />
    <ResearchLayout open={panelOpen} conversation={<>
      {liveDiscussion && <LiveDiscussionSummary tool={liveDiscussion} />}
      <div className="pi-messages" ref={viewport} onScroll={() => { const element = viewport.current!; follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < 80; if (follow.current) setUnread(false); }}>
        {!state.messages.length && !state.tools.length && <div className="pi-empty"><h2>{manualCompaction ? "正在压缩上下文" : handoff ? "正在开始排队研究" : busy ? "正在开始研究" : "提出研究问题"}</h2><p>说明需要检验的判断、资料范围，以及希望获得的结果。</p>{!busy && !state.run && meta.data?.title && meta.data.title !== "新研究" && <button className="button button-primary" onClick={() => send(meta.data!.title)}>以当前名称作为问题开始研究</button>}</div>}
        {(discussion?.scope || discussion?.focus) && <details className="confirmed-context"><summary>已确认的研究方向{discussion.focus ? "与验证重点" : ""}</summary>{discussion.scope && <><h3>研究方向</h3><Markdown text={discussion.scope} sessionId={id} openMaterial={openMaterial} /></>}{discussion.focus && <><h3>验证重点</h3><Markdown text={discussion.focus} sessionId={id} openMaterial={openMaterial} /></>}</details>}
        <ResearchConversation hiddenDiscussionId={hiddenDiscussionId} messages={state.messages} tools={state.tools} busy={researchBusy} waiting={Boolean(pendingDiscussion)} sessionId={id} openMaterial={openMaterial} />
        {state.approvals.filter(item => item.status === "pending").map(item => <Approval key={item.id} value={item} sessionId={id} />)}
        {!pendingDiscussion && pendingForms.map(document => <ResearchInteraction key={`${document.id}:${document.version ?? 1}`} document={document} sessionId={id} submit={submitForm} quote={quote} />)}
        {deliveries.length > 0 && <section aria-label="最新研究成果"><DeliveryLink delivery={deliveries.at(-1)!} open={openArtifact} /></section>}
        {state.run && <details className="pi-tool"><summary>{operation?.kind === "compact" ? "上次研究用量" : "运行用量"}</summary><p>模型请求：{state.run.used.modelRequests}{state.run.limits.modelRequests !== undefined ? ` / ${state.run.limits.modelRequests}` : ""}</p><p>工具调用：{state.run.used.toolCalls}{state.run.limits.toolCalls !== undefined ? ` / ${state.run.limits.toolCalls}` : ""}</p><p>计算次数：{state.run.used.calculations}{state.run.limits.calculations !== undefined ? ` / ${state.run.limits.calculations}` : ""}</p></details>}
        {Object.entries(state.notices).map(([name, value]) => <p className="pi-notice" key={name}>{value}</p>)}{state.run?.reason && <p className="pi-notice">{state.run.reason}</p>}
        {state.activity.retry && <p role="status" className="pi-notice">模型请求正在重试（第 {state.activity.retry.attempt} 次{state.activity.retry.maxAttempts !== undefined ? `，共 ${state.activity.retry.maxAttempts} 次` : ""}）…{state.activity.retry.delayMs !== undefined ? ` 本次等待 ${Math.ceil(state.activity.retry.delayMs / 1000)} 秒。` : ""}</p>}
        {state.activity.compaction && <p role="status" className="pi-notice">正在压缩会话上下文…</p>}
        {visibleError && <ErrorNotice message={visibleError} retry={() => void stream(signal => client.events(id, undefined, { signal, maxReconnects: 32 }))} />}
      </div>
      {unread && <button className="button pi-latest" onClick={() => { follow.current = true; setUnread(false); if (viewport.current) viewport.current.scrollTop = viewport.current.scrollHeight; }}>查看最新进展</button>}
      {pendingDiscussion && <DiscussionPanel key={`${pendingDiscussion.id}:${pendingDiscussion.version}`} sessionId={id} pending={pendingDiscussion} submit={submitDiscussion} openMaterial={openMaterial} sending={replyPending} />}
      <div className="pi-inputs">{inputs.data?.filter(input => ["queued", "interrupted"].includes(input.status)).map(input => <div className="pi-input" key={input.requestId}><p>{input.message}</p><span className="muted">{input.status === "interrupted" ? input.operationRequestId && !input.runId ? "消息尚未投递，已保留；请确认后再发送。" : "处理结束前尚未确认投递，请检查对话后重新发送"
          : input.operationRequestId && !input.runId ? "等待压缩完成，成功后自动发送" : input.priority === "steer" ? "等待当前工具完成后处理" : "等待当前研究完成后处理"}</span><div className="pi-actions">{input.status === "queued" ? <><button className="text-button" disabled={inputAction.isPending} onClick={() => inputAction.mutate({ id: input.requestId, action: "cancel" })}>撤回</button>{input.priority === "followUp" && <button className="text-button" disabled={inputAction.isPending} onClick={() => inputAction.mutate({ id: input.requestId, action: "promote" })}>提前处理</button>}</> : <button className="text-button" onClick={() => quote(input.message)}>放回输入框</button>}</div></div>)}{(inputs.isError || inputAction.isError) && <ErrorNotice message={messageOf(inputs.error ?? inputAction.error)} />}</div>
      {manualCompaction && <p className="pi-notice" role="status">压缩期间发送的消息会先保存，压缩成功后自动开始研究。</p>}
      <form className={`pi-composer${pendingDiscussion ? " discussion-composer" : ""}`} onSubmit={event => { event.preventDefault(); if (!enqueue.isPending && draft.message.trim()) send(); }}>
        <label className="sr-only" htmlFor="research-message">研究消息</label><textarea id="research-message" placeholder={pendingDiscussion ? "补充观点或修改要求会继续讨论；确认方向请使用上方按钮。" : "输入研究问题或补充要求…"} value={draft.message} onChange={event => setDraft({ ...draft, message: event.target.value })} maxLength={pendingDiscussion ? 12000 : 120000} rows={pendingDiscussion ? 2 : 3} onKeyDown={event => { if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) { event.preventDefault(); if (!enqueue.isPending) send(); } }} />
        <div className="pi-actions"><button className="button button-primary" disabled={!draft.message.trim() || enqueue.isPending || replyPending}><ArrowUp size={16} />{enqueue.isPending || replyPending ? "正在发送…" : pendingDiscussion ? "发送补充" : "发送"}</button>
          {!pendingDiscussion && (busy ? <><label className="pi-input-priority">处理顺序<select value={draft.priority} onChange={event => setDraft({ ...draft, priority: event.target.value })}><option value="steer">尽快处理</option><option value="followUp">当前研究结束后</option></select></label><button type="button" className="button" disabled={!activeRequestId || cancel.isPending} onClick={() => cancel.mutate()}><Square size={15} />{cancel.isPending ? "正在停止…" : "停止"}</button></> : <>{state.run && state.run.status !== "completed" && <button type="button" className="button" onClick={() => { const current = crypto.randomUUID(); requestId.current = current; void stream(signal => client.resume(id, { requestId: current, runId: state.run!.id }, { signal, maxReconnects: 32 })); }}><RefreshCw size={15} />恢复研究</button>}<button type="button" className="text-button" disabled={!state.messages.length} onClick={() => { const current = crypto.randomUUID(); requestId.current = current; void stream(signal => client.compact(id, current, { signal })); }}>压缩上下文</button></>)}
        </div>
      </form>
    </>} result={<><header className="pi-heading"><h2>{panel === "materials" ? "研究材料" : "研究结果"}</h2><button aria-label="关闭阅读区域" onClick={() => showPanel("closed")}><X size={18} /></button></header>
      {panel !== "materials" && state.tools.filter(tool => tool.status === "running" && tool.preview && (tool.name === "save_report" || tool.name === "save_note")).map(tool => <section key={tool.id} className="pi-live-draft" aria-label="正在形成的研究草稿"><span className="eyebrow">正在形成的研究草稿 · 尚未保存</span>{!tool.preview!.content.trimStart().startsWith("# ") && <h3>{tool.preview!.title}</h3>}<Markdown text={tool.preview!.content} sessionId={id} openMaterial={openMaterial} /></section>)}
      {panel === "materials" ? <Materials sessionId={id} selected={params.get("material")} line={Math.max(1, Number(params.get("line")) || 1)} select={openMaterial} busy={busy} />
        : <ResultPanel reporting={network.stage === "report"} discussion={discussion} sessionId={id} title={meta.data?.title ?? "研究"} selected={params.get("result") ?? ""} select={value => setParams(current => { const next = new URLSearchParams(current); next.set("result", value); return next; })} openMaterial={openMaterial} quote={quote} />}
    </>} />
  </section>;
}
function Approval({ value, sessionId }: { value: ApprovalView; sessionId: string }) {
  const [limit, setLimit] = useState(value.requestedLimit ?? value.maximum ?? 1);
  const decision = useMutation({ mutationFn: (approved: boolean) => client.decide(sessionId, value.id, approved, value.kind === "budget" && approved ? limit : undefined) });
  return <section className="pi-approval"><h3>{value.kind === "budget" ? "预算审批" : value.kind === "recovery" ? "计算恢复确认" : "工具授权"}</h3><p>{value.subject}</p><p className="muted">有效期至 {new Date(value.expiresAt).toLocaleTimeString()}</p>{value.kind === "budget" && <label className="field">批准额度<input type="number" min={1} max={value.maximum} value={limit} onChange={event => setLimit(Number(event.target.value))} /></label>}{decision.isError && <ErrorNotice message={messageOf(decision.error)} />}<div className="pi-actions"><button className="button button-primary" disabled={decision.isPending || decision.isSuccess} onClick={() => decision.mutate(true)}>批准</button><button className="button" disabled={decision.isPending || decision.isSuccess} onClick={() => decision.mutate(false)}>拒绝</button></div></section>;
}
