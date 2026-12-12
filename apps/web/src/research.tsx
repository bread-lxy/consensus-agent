import { useCallback, useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams } from "react-router-dom";
import { Archive, ArrowUp, Download, FileText, RefreshCw, Square, X } from "lucide-react";
import { SessionProjection, type ApprovalView, type WebEvent } from "@consensus/web-client";
import { client } from "./api";
import { downloadBlob, ErrorNotice, Loading, Markdown } from "./components";
import { messageOf, statusLabels } from "./model";
const toolLabels: Record<string, string> = { search_web: "搜索公开资料", read_source: "读取原始来源", read_material: "读取研究材料", search_materials: "检索研究材料", view_pdf_page: "查看 PDF 原页", save_note: "保存研究笔记", run_python: "执行研究计算" };

export function Research() { const { sessionId } = useParams(); return sessionId ? <ResearchSession key={sessionId} id={sessionId} /> : null; }
function ResearchSession({ id }: { id: string }) {
  const queries = useQueryClient(), controller = useRef<AbortController | null>(null), requestId = useRef<string | null>(null);
  const projection = useRef(new SessionProjection());
  const [, render] = useState(0), [streamBusy, setBusy] = useState(true), [error, setError] = useState(""), [message, setMessage] = useState(""), [notice, setNotice] = useState("");
  const [tokens, setTokens] = useState(0), [materialId, setMaterialId] = useState<string | null>(null), [showMaterials, setShowMaterials] = useState(false);
  const meta = useQuery({ queryKey: ["session-metadata", id], queryFn: () => client.sessionMetadata(id),
    refetchInterval: query => query.state.data?.titleStatus === "pending" ? 2000 : false });
  const metadata = useMutation({ mutationFn: (input: { title?: string; archived?: boolean }) => client.updateSession(id, input), onSuccess: data => { queries.setQueryData(["session-metadata", id], data); void queries.invalidateQueries({ queryKey: ["sessions"] }); } });
  const stream = useCallback(async (events: (signal: AbortSignal) => AsyncGenerator<WebEvent>, sending = false) => {
    controller.current?.abort();
    const active = new AbortController(); controller.current = active;
    setBusy(true); setError(""); setNotice(""); setTokens(0);
    try {
      for await (const event of events(active.signal)) {
        if (active.signal.aborted) return;
        if (event.requestId) requestId.current = event.requestId;
        projection.current.accept(event);
        if (sending) { setMessage(""); sending = false; }
        if (event.body.type === "error") setError(event.body.data.message);
        if (event.body.type === "usage") { const count = event.body.data.totalTokens; setTokens(value => value + count); }
        if (event.body.type === "compaction") setNotice(event.body.data.phase === "start" ? "正在压缩会话上下文…" : "上下文压缩结束");
        if (event.body.type === "retry") setNotice(event.body.data.phase === "start" ? `模型请求正在重试（第 ${event.body.data.attempt} 次）…` : "模型重试结束");
        if (event.body.type === "alert") setNotice("模型服务出现限流，请留意重试状态。");
        render(value => value + 1);
      }
    } catch (failure) { if (!active.signal.aborted) setError(messageOf(failure)); }
    finally {
      if (controller.current === active && !active.signal.aborted) {
        setBusy(false); void queries.invalidateQueries({ queryKey: ["materials", id] }); void queries.invalidateQueries({ queryKey: ["sessions"] }); void queries.invalidateQueries({ queryKey: ["session-metadata", id] });
      }
    }
  }, [id, queries]);
  useEffect(() => { void stream(signal => client.events(id, undefined, { signal, maxReconnects: 32 })); return () => controller.current?.abort(); }, [id, stream]);
  const state = projection.current;
  const visibleMessages = state.messages.filter(item => item.error || item.blocks.some(block => block.text));
  const busy = streamBusy || state.run?.status === "running";
  const cancel = useMutation({ mutationFn: () => client.cancel(id, requestId.current!, state.run?.id), onError: error => setError(messageOf(error)) });
  const send = (text = message) => {
    const current = crypto.randomUUID(); requestId.current = current;
    void stream(signal => client.chat({ sessionId: id, requestId: current, message: text }, { signal, maxReconnects: 32 }), true);
  };
  return <section className="pi-research"><header className="pi-research-header"><div><span className="eyebrow">研究会话</span><h1>{meta.data?.title ?? "研究"}</h1><span className="muted">{busy ? "正在处理" : statusLabels[state.run?.status ?? ""] ?? "可以开始研究"}{tokens > 0 ? ` · 本次收到 ${tokens.toLocaleString()} Token` : ""}</span></div><div className="pi-actions">
    <button className="button" onClick={() => { const title = window.prompt("研究名称", meta.data?.title ?? ""); if (title?.trim()) metadata.mutate({ title }); }}>重命名</button>
    <button className="button" disabled={metadata.isPending} onClick={() => metadata.mutate({ archived: !meta.data?.archived })}><Archive size={15} />{meta.data?.archived ? "恢复归档" : "归档"}</button><button className="button" onClick={() => setShowMaterials(value => !value)}><FileText size={15} />材料</button></div></header>
    {(meta.isError || metadata.isError) && <ErrorNotice message={messageOf(meta.error ?? metadata.error)} />}
    {meta.data?.titleStatus === "pending" && <p className="pi-notice" role="status">正在生成研究标题…</p>}
    {meta.data?.titleStatus === "failed" && <p className="pi-notice">标题生成未完成，当前显示问题摘要；可以随时重命名。</p>}
    <div className={`pi-research-grid ${showMaterials ? "show-materials" : ""}`}><div className="pi-conversation"><div className="pi-messages">
      {!state.messages.length && <div className="pi-empty"><h2>{busy ? "正在开始研究" : "提出研究问题"}</h2><p>说明需要检验的判断、资料范围，以及希望获得的结果。</p>{!busy && !state.run && meta.data?.title && meta.data.title !== "新研究" && <button className="button button-primary" onClick={() => send(meta.data!.title)}>以当前名称作为问题开始研究</button>}</div>}
      {visibleMessages.map(item => <article className={`pi-message pi-message-${item.role}`} key={item.id}><div className="eyebrow">{item.role === "user" ? "你" : "Consensus"}</div>{[...item.blocks].sort((a, b) => a.index - b.index).map(block => block.channel === "thinking" ? <details className="pi-thinking" key={`${block.index}-${block.channel}`}><summary>思考内容</summary><Markdown text={block.text} /></details> : <Markdown key={`${block.index}-${block.channel}`} text={block.text} />)}{item.error && <ErrorNotice message={item.error} />}</article>)}
      {!!state.tools.length && <section className="pi-tools" aria-label="工具执行过程"><h2>处理过程</h2>{state.tools.map(tool => <details key={tool.id} open={tool.status === "running"} className="pi-tool"><summary><span>{toolLabels[tool.name] ?? tool.name}</span><span>{tool.progress?.message ?? statusLabels[tool.status] ?? tool.status}</span></summary>{tool.result && <pre>{tool.result}</pre>}{tool.calculation?.output_files.map(file => <p key={file.name}>{file.name} · {file.status === "saved" ? "已保存" : file.reason ?? file.status}{file.material_id && <button className="text-button" onClick={() => { setMaterialId(file.material_id!); setShowMaterials(true); }}>查看文件</button>}</p>)}{tool.durationMs !== undefined && <small>{(tool.durationMs / 1000).toFixed(1)} 秒</small>}</details>)}</section>}
      {state.approvals.filter(item => item.status === "pending").map(item => <Approval key={item.id} value={item} sessionId={id} />)}
      {state.run && <details className="pi-tool"><summary>运行用量</summary><p>模型请求：{state.run.used.modelRequests}{state.run.limits.modelRequests !== undefined ? ` / ${state.run.limits.modelRequests}` : ""}</p><p>工具调用：{state.run.used.toolCalls}{state.run.limits.toolCalls !== undefined ? ` / ${state.run.limits.toolCalls}` : ""}</p><p>计算次数：{state.run.used.calculations}{state.run.limits.calculations !== undefined ? ` / ${state.run.limits.calculations}` : ""}</p></details>}
      {Object.entries(state.notices).map(([name, value]) => <p className="pi-notice" key={name}>{value}</p>)}{state.run?.reason && <p className="pi-notice">{state.run.reason}</p>}{notice && <p role="status" className="pi-notice">{notice}</p>}
      {error && <ErrorNotice message={error} retry={() => void stream(signal => client.events(id, undefined, { signal, maxReconnects: 32 }))} />}
    </div><form className="pi-composer" onSubmit={event => { event.preventDefault(); if (!busy && message.trim()) send(); }}>
      <label className="sr-only" htmlFor="research-message">研究消息</label><textarea id="research-message" placeholder="输入研究问题或补充要求…" value={message} onChange={event => setMessage(event.target.value)} maxLength={120000} disabled={busy} rows={3} />
      <div className="pi-actions">{busy ? <button type="button" className="button" disabled={!requestId.current || cancel.isPending} onClick={() => cancel.mutate()}><Square size={15} />{cancel.isPending ? "正在停止…" : "停止"}</button> : <><button className="button button-primary" disabled={!message.trim()}><ArrowUp size={16} />发送</button>{state.run && state.run.status !== "completed" && <button type="button" className="button" onClick={() => { const current = crypto.randomUUID(); requestId.current = current; void stream(signal => client.resume(id, { requestId: current, runId: state.run!.id }, { signal, maxReconnects: 32 })); }}><RefreshCw size={15} />恢复研究</button>}<button type="button" className="text-button" disabled={!state.messages.length} onClick={() => { const current = crypto.randomUUID(); requestId.current = current; void stream(signal => client.compact(id, current, { signal })); }}>压缩上下文</button></>}</div>
    </form></div><aside className="pi-materials"><header className="pi-heading"><h2>研究材料</h2><button className="pi-mobile-close" aria-label="关闭材料" onClick={() => setShowMaterials(false)}><X size={18} /></button></header><Materials sessionId={id} selected={materialId} select={setMaterialId} /></aside></div>
  </section>;
}
function Approval({ value, sessionId }: { value: ApprovalView; sessionId: string }) {
  const [limit, setLimit] = useState(value.requestedLimit ?? value.maximum ?? 1);
  const decision = useMutation({ mutationFn: (approved: boolean) => client.decide(sessionId, value.id, approved, value.kind === "budget" && approved ? limit : undefined) });
  return <section className="pi-approval"><h3>{value.kind === "budget" ? "预算审批" : value.kind === "recovery" ? "计算恢复确认" : "工具授权"}</h3><p>{value.subject}</p><p className="muted">有效期至 {new Date(value.expiresAt).toLocaleTimeString()}</p>{value.kind === "budget" && <label className="field">批准额度<input type="number" min={1} max={value.maximum} value={limit} onChange={event => setLimit(Number(event.target.value))} /></label>}{decision.isError && <ErrorNotice message={messageOf(decision.error)} />}<div className="pi-actions"><button className="button button-primary" disabled={decision.isPending || decision.isSuccess} onClick={() => decision.mutate(true)}>批准</button><button className="button" disabled={decision.isPending || decision.isSuccess} onClick={() => decision.mutate(false)}>拒绝</button></div></section>;
}
function Materials({ sessionId, selected, select }: { sessionId: string; selected: string | null; select: (id: string | null) => void }) {
  const [query, setQuery] = useState(""), [offset, setOffset] = useState(0);
  const rows = useQuery({ queryKey: ["materials", sessionId, query, offset], queryFn: () => client.materials(sessionId, { query, offset }) });
  return <>{selected ? <Material key={selected} sessionId={sessionId} materialId={selected} back={() => select(null)} /> : <><label className="field">搜索材料<input value={query} onChange={event => { setQuery(event.target.value); setOffset(0); }} placeholder="标题、正文或材料 ID" /></label>{rows.isPending ? <Loading /> : rows.isError ? <ErrorNotice message={messageOf(rows.error)} /> : <><p className="muted">{rows.data.total} 份材料</p>{rows.data.matches.map(item => <button className="pi-material-row" key={item.material_id} onClick={() => select(item.material_id)}><span>{item.material_id} · {item.kind}</span><strong>{item.title}</strong><small>{item.excerpt}</small></button>)}<div className="pi-actions"><button disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 20))}>上一页</button><button disabled={rows.data.next_offset === null} onClick={() => setOffset(rows.data.next_offset!)}>下一页</button></div></>}</>}</>;
}
function Material({ sessionId, materialId, back }: { sessionId: string; materialId: string; back: () => void }) {
  const [line, setLine] = useState(1);
  const content = useQuery({ queryKey: ["material", sessionId, materialId, line], queryFn: () => client.material(sessionId, materialId, line) });
  const file = useMutation({ mutationFn: async () => downloadBlob(await client.download(sessionId, materialId), content.data?.file?.name ?? `${materialId}.txt`) });
  return <><button className="text-button" onClick={back}>返回材料列表</button>
    {content.isPending ? <Loading /> : content.isError ? <ErrorNotice message={messageOf(content.error)} /> : <>
      <h3>{content.data.title}</h3><p className="muted">{content.data.citation}</p>
      {content.data.url && <a className="text-button" href={content.data.url} target="_blank" rel="noopener noreferrer">打开原始来源</a>}
      {content.data.file && <button className="button" disabled={file.isPending} onClick={() => file.mutate()}><Download size={16} />下载 {content.data.file.name}</button>}
      {content.data.file && /^image\/(png|jpeg|webp|gif)$/.test(content.data.file.mediaType) && <MaterialImage sessionId={sessionId} materialId={materialId} title={content.data.title} />}
      {content.data.warnings?.map(value => <p className="pi-notice" key={value}>{value}</p>)}
      <pre className="pi-material-content">{content.data.lines.map(value => `${value.line}  ${value.text}`).join("\n")}</pre>
      <div className="pi-actions"><button disabled={line <= 1} onClick={() => setLine(Math.max(1, line - 40))}>上一段</button><button disabled={content.data.next_line === null} onClick={() => setLine(content.data.next_line!)}>下一段</button></div>
    </>}{file.isError && <ErrorNotice message={messageOf(file.error)} />}</>;
}
function MaterialImage({ sessionId, materialId, title }: { sessionId: string; materialId: string; title: string }) {
  const image = useQuery({ queryKey: ["material-image", sessionId, materialId], queryFn: () => client.download(sessionId, materialId) });
  const [url, setUrl] = useState("");
  useEffect(() => { if (!image.data) return; const value = URL.createObjectURL(image.data); setUrl(value); return () => URL.revokeObjectURL(value); }, [image.data]);
  return image.isPending ? <Loading label="正在读取图片…" /> : image.isError ? <ErrorNotice message={messageOf(image.error)} /> : url ? <img className="pi-figure" src={url} alt={title} /> : null;
}
