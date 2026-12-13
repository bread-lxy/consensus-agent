import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams, useSearchParams } from "react-router-dom";
import { Archive, ArrowUp, FileText, RefreshCw, Square, X } from "lucide-react";
import { SessionProjection, type ApprovalView, type ToolView, type WebEvent } from "@consensus/web-client";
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
const toolLabels: Record<string, string> = { search_web: "搜索公开资料", read_source: "读取原始来源", read_material: "读取研究材料", search_materials: "检索研究材料", view_pdf_page: "查看 PDF 原页", save_note: "保存研究笔记", run_python: "执行研究计算" };

export function Research() { const { sessionId } = useParams(); return sessionId ? <ResearchSession key={sessionId} id={sessionId} /> : null; }
function ResearchSession({ id }: { id: string }) {
  const queries = useQueryClient(), controller = useRef<AbortController | null>(null), requestId = useRef<string | null>(null);
  const projection = useRef(new SessionProjection()), viewport = useRef<HTMLDivElement>(null), follow = useRef(true);
  const lastRefresh = useRef(0);
  const [revision, render] = useState(0), [streamBusy, setBusy] = useState(true), [error, setError] = useState(""), [unread, setUnread] = useState(false);
  const [tokens, setTokens] = useState(0), [now, setNow] = useState(Date.now());
  const [draft, setDraft] = useDraft(`session:${id}`, { message: "", priority: "steer", requestId: "", fingerprint: "" });
  const draftRef = useRef(draft); draftRef.current = draft;
  const [params, setParams] = useSearchParams();
  const mobile = useMedia("screen and (max-width: 1100px)");
  const panel = params.get("panel") ?? "results", panelOpen = params.get("panel") !== "closed" && (!mobile || params.has("panel"));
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
  const state = projection.current, operation = state.operation;
  // 压缩是独立操作；上一轮研究已经完成时，也可以继续保存待发消息。
  const handoff = Boolean(state.done?.nextRequestId);
  const busy = streamBusy || handoff || (operation ? operation.status === "active" : state.run?.status === "running");
  const manualCompaction = operation?.kind === "compact" && operation.status === "active";
  const researchBusy = busy && operation?.kind !== "compact";
  const activeRequestId = operation?.status === "active" ? operation.requestId : state.done?.nextRequestId ?? requestId.current;
  const visibleError = error || state.error?.message || state.done?.error?.message;
  const compactStatus = { active: "正在压缩上下文", completed: "上下文压缩已完成", failed: "上下文压缩失败", cancelled: "上下文压缩已取消", interrupted: "上下文压缩已中断" };
  const operationStatus = handoff ? error ? "后续研究连接中断，请重新连接查看状态。" : "正在开始排队研究…" : operation?.kind === "compact" ? compactStatus[operation.status]
    : busy ? "正在处理" : statusLabels[operation?.status ?? state.run?.status ?? ""] ?? "可以开始研究";
  const inputs = useQuery({ queryKey: ["inputs", id], queryFn: () => client.inputs(id), refetchInterval: busy ? 2000 : false });
  useEffect(() => { if (!busy) return; const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, [busy]);
  useEffect(() => { if (!viewport.current) return; if (follow.current) viewport.current.scrollTop = viewport.current.scrollHeight; else setUnread(true); }, [revision]);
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
    const message = text.trim(); if (!message) return;
    const priority = draft.priority === "followUp" ? "followUp" : "steer", fingerprint = JSON.stringify({ message, priority, busy });
    const current = draft.fingerprint === fingerprint && draft.requestId ? draft.requestId : crypto.randomUUID();
    setDraft({ ...draft, message: text, requestId: current, fingerprint });
    follow.current = true; setUnread(false);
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
    waiting: state.approvals.some(item => item.status === "pending"), sections: results.data?.sections, documents: results.data?.documents });
  const tool = (value: ToolView) => <ToolCard key={value.id} tool={value} openMaterial={openMaterial} />;
  const elapsed = researchBusy && state.run?.status === "running" ? Math.max(0, Math.floor((now - Date.parse(state.run.startedAt)) / 1000)) : null;
  return <section className="pi-research"><header className="pi-research-header"><div><span className="eyebrow">研究会话</span><h1>{meta.data?.title ?? "研究"}</h1><span className="muted" role="status">{operationStatus}{elapsed !== null ? ` · ${Math.floor(elapsed / 60)} 分 ${elapsed % 60} 秒` : ""}{tokens > 0 ? ` · 本次收到 ${tokens.toLocaleString()} Token` : ""}</span>{operation?.kind === "compact" && state.run && <span className="muted"> · 上次研究：{statusLabels[state.run.status] ?? state.run.status}</span>}</div><div className="pi-actions">
    <button className="button" onClick={() => { const title = window.prompt("研究名称", meta.data?.title ?? ""); if (title?.trim()) metadata.mutate({ title }); }}>重命名</button>
    <button className="button" disabled={metadata.isPending} onClick={() => metadata.mutate({ archived: !meta.data?.archived })}><Archive size={15} />{meta.data?.archived ? "恢复归档" : "归档"}</button><button className="button" onClick={() => showPanel("results")}><FileText size={15} />结果</button><button className="button" onClick={() => showPanel("materials")}>材料</button></div></header>
    <ResearchDetails details={<><p>{state.messages.find(message => message.role === "user")?.blocks.filter(block => block.channel === "text").map(block => block.text).join("\n") ?? "研究问题尚未提交。"}</p>{results.data && <ResearchContext value={results.data} />}</>} />
    <ResearchStageBar statuses={network.stageStatuses} openArtifact={openArtifact} />
    {(meta.isError || metadata.isError) && <ErrorNotice message={messageOf(meta.error ?? metadata.error)} />}
    {meta.data?.titleStatus === "pending" && <p className="pi-notice" role="status">正在生成研究标题…</p>}
    {meta.data?.titleStatus === "failed" && <p className="pi-notice">标题生成未完成，当前显示问题摘要。<button className="text-button" disabled={retryTitle.isPending} onClick={() => retryTitle.mutate()}>重新生成标题</button></p>}
    {retryTitle.isError && <ErrorNotice message={messageOf(retryTitle.error)} />}
    <PiActivityNetwork sessionId={id} messages={state.messages} tools={state.tools} run={state.run} busy={researchBusy} waiting={state.approvals.some(item => item.status === "pending")} openTool={toolId => { const element = document.getElementById(`pi-tool-${toolId}`); if (element instanceof HTMLDetailsElement) { element.open = true; element.scrollIntoView?.({ block: "center" }); element.focus(); } }} />
    <ResearchLayout open={panelOpen} conversation={<>
      <div className="pi-messages" ref={viewport} onScroll={() => { const element = viewport.current!; follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < 80; if (follow.current) setUnread(false); }}>
        {!state.messages.length && <div className="pi-empty"><h2>{manualCompaction ? "正在压缩上下文" : handoff ? "正在开始排队研究" : busy ? "正在开始研究" : "提出研究问题"}</h2><p>说明需要检验的判断、资料范围，以及希望获得的结果。</p>{!busy && !state.run && meta.data?.title && meta.data.title !== "新研究" && <button className="button button-primary" onClick={() => send(meta.data!.title)}>以当前名称作为问题开始研究</button>}</div>}
        {state.messages.map(item => <Fragment key={item.id}>{(item.error || item.blocks.some(block => block.text)) && <article className={`pi-message pi-message-${item.role}`}><div className="eyebrow">{item.role === "user" ? "你" : "Consensus"}</div>{[...item.blocks].sort((a, b) => a.index - b.index).map(block => block.channel === "thinking" ? <details className="pi-thinking" key={`${block.index}-${block.channel}`}><summary>思考内容</summary><Markdown sessionId={id} text={block.text} openMaterial={openMaterial} /></details> : <Markdown key={`${block.index}-${block.channel}`} text={block.text} sessionId={id} openMaterial={openMaterial} />)}{item.error && <ErrorNotice message={item.error} />}</article>}{state.tools.filter(value => value.afterMessageId === item.id).map(tool)}</Fragment>)}
        <section aria-label="工具执行过程">{state.tools.filter(value => !value.afterMessageId || !state.messages.some(message => message.id === value.afterMessageId)).map(tool)}</section>
        {state.approvals.filter(item => item.status === "pending").map(item => <Approval key={item.id} value={item} sessionId={id} />)}
        {pendingForms.map(document => <ResearchInteraction key={`${document.id}:${document.version ?? 1}`} document={document} sessionId={id} submit={submitForm} quote={quote} />)}
        {deliveries.length > 0 && <section aria-label="最新研究成果"><DeliveryLink delivery={deliveries.at(-1)!} open={openArtifact} /></section>}
        {state.run && <details className="pi-tool"><summary>{operation?.kind === "compact" ? "上次研究用量" : "运行用量"}</summary><p>模型请求：{state.run.used.modelRequests}{state.run.limits.modelRequests !== undefined ? ` / ${state.run.limits.modelRequests}` : ""}</p><p>工具调用：{state.run.used.toolCalls}{state.run.limits.toolCalls !== undefined ? ` / ${state.run.limits.toolCalls}` : ""}</p><p>计算次数：{state.run.used.calculations}{state.run.limits.calculations !== undefined ? ` / ${state.run.limits.calculations}` : ""}</p></details>}
        {Object.entries(state.notices).map(([name, value]) => <p className="pi-notice" key={name}>{value}</p>)}{state.run?.reason && <p className="pi-notice">{state.run.reason}</p>}
        {state.activity.retry && <p role="status" className="pi-notice">模型请求正在重试（第 {state.activity.retry.attempt} 次{state.activity.retry.maxAttempts !== undefined ? `，共 ${state.activity.retry.maxAttempts} 次` : ""}）…{state.activity.retry.delayMs !== undefined ? ` 本次等待 ${Math.ceil(state.activity.retry.delayMs / 1000)} 秒。` : ""}</p>}
        {state.activity.compaction && <p role="status" className="pi-notice">正在压缩会话上下文…</p>}
        {visibleError && <ErrorNotice message={visibleError} retry={() => void stream(signal => client.events(id, undefined, { signal, maxReconnects: 32 }))} />}
      </div>
      {unread && <button className="button pi-latest" onClick={() => { follow.current = true; setUnread(false); if (viewport.current) viewport.current.scrollTop = viewport.current.scrollHeight; }}>查看最新进展</button>}
      <div className="pi-inputs">{inputs.data?.filter(input => ["queued", "interrupted"].includes(input.status)).map(input => <div className="pi-input" key={input.requestId}><p>{input.message}</p><span className="muted">{input.status === "interrupted" ? input.operationRequestId && !input.runId ? "消息尚未投递，已保留；请确认后再发送。" : "处理结束前尚未确认投递，请检查对话后重新发送"
          : input.operationRequestId && !input.runId ? "等待压缩完成，成功后自动发送" : input.priority === "steer" ? "等待当前工具完成后处理" : "等待当前研究完成后处理"}</span><div className="pi-actions">{input.status === "queued" ? <><button className="text-button" disabled={inputAction.isPending} onClick={() => inputAction.mutate({ id: input.requestId, action: "cancel" })}>撤回</button>{input.priority === "followUp" && <button className="text-button" disabled={inputAction.isPending} onClick={() => inputAction.mutate({ id: input.requestId, action: "promote" })}>提前处理</button>}</> : <button className="text-button" onClick={() => quote(input.message)}>放回输入框</button>}</div></div>)}{(inputs.isError || inputAction.isError) && <ErrorNotice message={messageOf(inputs.error ?? inputAction.error)} />}</div>
      {manualCompaction && <p className="pi-notice" role="status">压缩期间发送的消息会先保存，压缩成功后自动开始研究。</p>}
      <form className="pi-composer" onSubmit={event => { event.preventDefault(); if (!enqueue.isPending && draft.message.trim()) send(); }}>
        <label className="sr-only" htmlFor="research-message">研究消息</label><textarea id="research-message" placeholder="输入研究问题或补充要求…" value={draft.message} onChange={event => setDraft({ ...draft, message: event.target.value })} maxLength={120000} rows={3} onKeyDown={event => { if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) { event.preventDefault(); if (!enqueue.isPending) send(); } }} />
        <div className="pi-actions"><button className="button button-primary" disabled={!draft.message.trim() || enqueue.isPending}><ArrowUp size={16} />{enqueue.isPending ? "正在发送…" : "发送"}</button>
          {busy ? <><label className="pi-input-priority">处理顺序<select value={draft.priority} onChange={event => setDraft({ ...draft, priority: event.target.value })}><option value="steer">尽快处理</option><option value="followUp">当前研究结束后</option></select></label><button type="button" className="button" disabled={!activeRequestId || cancel.isPending} onClick={() => cancel.mutate()}><Square size={15} />{cancel.isPending ? "正在停止…" : "停止"}</button></> : <>{state.run && state.run.status !== "completed" && <button type="button" className="button" onClick={() => { const current = crypto.randomUUID(); requestId.current = current; void stream(signal => client.resume(id, { requestId: current, runId: state.run!.id }, { signal, maxReconnects: 32 })); }}><RefreshCw size={15} />恢复研究</button>}<button type="button" className="text-button" disabled={!state.messages.length} onClick={() => { const current = crypto.randomUUID(); requestId.current = current; void stream(signal => client.compact(id, current, { signal })); }}>压缩上下文</button></>}
        </div>
      </form>
    </>} result={<><header className="pi-heading"><h2>{panel === "materials" ? "研究材料" : "研究结果"}</h2><button aria-label="关闭阅读区域" onClick={() => showPanel("closed")}><X size={18} /></button></header>
      {panel === "materials" ? <Materials sessionId={id} selected={params.get("material")} line={Math.max(1, Number(params.get("line")) || 1)} select={openMaterial} busy={busy} />
        : <ResultPanel sessionId={id} title={meta.data?.title ?? "研究"} selected={params.get("result") ?? ""} select={value => setParams(current => { const next = new URLSearchParams(current); next.set("result", value); return next; })} openMaterial={openMaterial} quote={quote} />}
    </>} />
  </section>;
}
function ToolCard({ tool, openMaterial }: { tool: ToolView; openMaterial: (id: string, line?: number) => void }) {
  const [open, setOpen] = useState(tool.status === "running");
  return <details id={`pi-tool-${tool.id}`} tabIndex={-1} open={open} onToggle={event => setOpen(event.currentTarget.open)} className="pi-tool"><summary><span>{toolLabels[tool.name] ?? tool.name}</span><span>{tool.progress?.message ?? statusLabels[tool.status] ?? tool.status}</span></summary>{tool.result && <pre>{tool.result}</pre>}{tool.truncated && <p className="muted">工具摘要已截短，完整资料请打开材料。</p>}{tool.calculation?.output_files.map(file => <p key={file.name}>{file.name} · {file.status === "saved" ? "已保存" : file.reason ?? file.status}{file.material_id && <button className="text-button" onClick={() => openMaterial(file.material_id!)}>查看文件</button>}</p>)}{tool.durationMs !== undefined && <small>{(tool.durationMs / 1000).toFixed(1)} 秒</small>}</details>;
}
function Approval({ value, sessionId }: { value: ApprovalView; sessionId: string }) {
  const [limit, setLimit] = useState(value.requestedLimit ?? value.maximum ?? 1);
  const decision = useMutation({ mutationFn: (approved: boolean) => client.decide(sessionId, value.id, approved, value.kind === "budget" && approved ? limit : undefined) });
  return <section className="pi-approval"><h3>{value.kind === "budget" ? "预算审批" : value.kind === "recovery" ? "计算恢复确认" : "工具授权"}</h3><p>{value.subject}</p><p className="muted">有效期至 {new Date(value.expiresAt).toLocaleTimeString()}</p>{value.kind === "budget" && <label className="field">批准额度<input type="number" min={1} max={value.maximum} value={limit} onChange={event => setLimit(Number(event.target.value))} /></label>}{decision.isError && <ErrorNotice message={messageOf(decision.error)} />}<div className="pi-actions"><button className="button button-primary" disabled={decision.isPending || decision.isSuccess} onClick={() => decision.mutate(true)}>批准</button><button className="button" disabled={decision.isPending || decision.isSuccess} onClick={() => decision.mutate(false)}>拒绝</button></div></section>;
}
