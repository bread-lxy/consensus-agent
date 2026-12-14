import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { Overview, DeliveryLink } from "./ResearchArtifacts";
import { ConsensusView } from "./ConsensusView";
import { HypothesesView, RevisionsView } from "./ResearchViews";
import { EvidenceView } from "./EvidenceView";
import { ResearchNotebook } from "./ResearchNotebook";
import { isReport, projectResults } from "./result-model";
import { ResultSession } from "./result-components";
import "./research.css";
import type { DiscussionState, ResearchResults, ResearchSection } from "@consensus/web-client";
import { client } from "./api";
import { downloadBlob, ErrorNotice, Loading, Markdown } from "./components";
import { messageOf } from "./model";

const views = { overview: "研究总览", report: "报告与版本", evidence: "证据与来源", consensus: "主要观点与分歧", hypotheses: "待验证判断", revisions: "核查结果", files: "计算与文件" };
const noFigures: [] = [];
type View = keyof typeof views;
export function ResultPanel({ sessionId, title, selected, select, openMaterial, quote, discussion, reporting }: {
  sessionId: string; title: string; selected: string; select: (id: string) => void;
  openMaterial: (id: string, line?: number) => void; quote: (text: string) => void; discussion?: DiscussionState; reporting?: boolean;
}) {
  const result = useQuery({ queryKey: ["results", sessionId], queryFn: () => client.results(sessionId) });
  const navigate = useNavigate(), [params, setParams] = useSearchParams();
  const view = (Object.hasOwn(views, params.get("view") ?? "") ? params.get("view") : "overview") as View;
  const show = (value: View) => setParams(previous => { const next = new URLSearchParams(previous); next.set("view", value); return next; });
  const content = useRef<HTMLDivElement>(null), [selection, setSelection] = useState("");
  // 报告只读取后端整理的回答和笔记。来源文件通过材料接口读取提取后的正文。
  const documents = result.data?.documents ?? [];
  const current = documents.find(document => document.id === selected) ?? documents.findLast(isReport) ?? documents.findLast(document => document.kind === "note" && document.role !== "response" && document.role !== "record");
  const text = current?.markdown ?? "";
  const sectionDocument = current ?? documents.findLast(document => document.kind === "answer");
  const sections = (result.data?.sections ?? []).filter(section => section.documentId === sectionDocument?.id || documents.some(document => document.id === section.documentId && document.kind === "note"));
  const grouped = (category: ResearchSection["category"]) => sections.filter(section => section.category === category);
  const file = useMutation({ mutationFn: async (format: "markdown" | "json" | "csv") => {
    const blob = format === "markdown" && current?.kind === "note" ? await client.exportResearch(sessionId, format, undefined, current.id) : await client.exportResearch(sessionId, format, current?.messageId);
    downloadBlob(blob, format === "markdown" ? `${title.slice(0, 80)}.md` : format === "json" ? "research.json" : "evidence.csv");
  } });
  useEffect(() => setSelection(""), [current?.id, view]);
  if (result.isPending) return <Loading />;
  if (result.isError) return <ErrorNotice message={messageOf(result.error)} retry={() => void result.refetch()} />;
  const { bundle, conversation } = projectResults(result.data, title, current);
  if (discussion) { bundle.task.phase = discussion.pending ? `waiting_${discussion.pending.kind}` : reporting ? "report" : discussion.phase; if (discussion.pending) bundle.task.status = "waiting_user"; }
  const openEvidence = (item: { id: string }) => openMaterial(item.id);
  const openDelivery = (target: string) => { if (target.startsWith("delivery:")) setParams(previous => { const next = new URLSearchParams(previous); next.set("result", target.slice(9)); next.set("view", "report"); return next; }); else show(target as View); };
  return <ResultSession value={{ sessionId, openMaterial }}><div className="pi-results artifact-panel">
    <nav className="artifact-navigation" aria-label="研究结果分区">{Object.entries(views).map(([key, label]) => <button key={key} aria-current={view === key ? "page" : undefined} onClick={() => show(key as View)}>{label}</button>)}</nav>
    <ResearchContext value={result.data} />
    <div className="pi-actions pi-result-actions"><button className="text-button" onClick={() => navigate("/new", { state: { parentSessionId: sessionId, context: `关联研究：${title}\n${text.slice(0, 10000)}` } })}>新建关联研究</button></div>
    {view === "overview" && <section aria-label="研究总览"><Overview bundle={bundle} conversation={conversation} open={openDelivery} /></section>}
    {view === "report" && (!current ? <p className="pi-empty">{documents.some(document => document.role === "response" || document.kind === "answer") ? "尚未保存正式报告或研究笔记，可在下方查看对话回答。" : "尚未保存正式报告或研究笔记。"}</p> : <>
      <label className="field">结果与版本<select value={current.id} onChange={event => select(event.target.value)}>{documents.filter(document => document.kind === "note" && document.role !== "response" && document.role !== "record" || document.id === selected).map(document => <option value={document.id} key={document.id}>{document.title}{document.createdAt ? ` · ${new Date(document.createdAt).toLocaleString()}` : ""}</option>)}</select></label>
      {!!conversation.deliveries.filter(item => item.kind === "report").length && <section className="report-history"><h3>报告版本</h3><div className="delivery-list">{conversation.deliveries.filter(item => item.kind === "report").toReversed().map(item => <div key={item.id}><DeliveryLink delivery={item} open={openDelivery} /><p className="row-meta">保存于 {item.createdAt ? new Date(item.createdAt).toLocaleString() : "未提供"} · {item.evidenceIds.length} 条引用</p></div>)}</div></section>}
      <div className="pi-actions pi-export-actions"><button className="button" disabled={!text || file.isPending} onClick={() => file.mutate("markdown")}>下载 Markdown</button><button className="button" disabled={!text} onClick={() => window.print()}>打印 / PDF</button></div>
      <p className="muted">选中正文后，可以引用原文继续提问。PDF 使用浏览器打印中的“保存为 PDF”。</p>
      {!!selection && <div className="pi-actions pi-quote-actions">{["解释", "核查", "修改"].map(action => <button className="button" key={action} onClick={() => quote(`请${action}以下内容（${current.title}，${current.id}）：\n\n${selection.split("\n").map(line => `> ${line}`).join("\n")}\n\n`)}>{action}选中内容</button>)}</div>}
      <article className="pi-print-report delivery-document" ref={content} onMouseUp={event => {
        if (event.target instanceof Element && event.target.closest("button,a")) return;
        const range = window.getSelection();
        setSelection(range && range.rangeCount && content.current?.contains(range.getRangeAt(0).commonAncestorContainer) ? range.toString().trim().slice(0, 6000) : "");
      }}><h2>{title}</h2><p className="muted">{current.title}</p><Markdown text={text} sessionId={sessionId} openMaterial={openMaterial} figures={current.result?.figures ?? noFigures} />
        <section className="pi-source-index"><h3>材料索引（{result.data.materials.length}）</h3>{result.data.materials.map(material => <p key={material.material_id}><button className="text-button" onClick={() => openMaterial(material.material_id)}>{material.material_id} · {material.title}</button>{material.url && <> · <a href={material.url} target="_blank" rel="noopener noreferrer">原始来源</a></>}</p>)}</section>
      </article>
    </>)}
    {view === "consensus" && <ConsensusView bundle={bundle} openEvidence={openEvidence} />}
    {view === "hypotheses" && <HypothesesView bundle={bundle} openEvidence={openEvidence} />}
    {view === "revisions" && <RevisionsView bundle={bundle} openEvidence={openEvidence} />}
    {view === "revisions" && <ResearchNotebook sessionId={sessionId} evidence={bundle.evidence} openEvidence={openEvidence} openMaterial={openMaterial} active={result.data.run?.status === "running"} mode="audits" />}
    {(view === "consensus" || view === "hypotheses" || view === "revisions") && !!grouped(view).length && <section className="pi-result-sections"><h3>正文记录</h3>{grouped(view).map(section => <article className="overview-card" key={section.id}><button className="text-button" onClick={() => { setParams(previous => { const next = new URLSearchParams(previous); next.set("result", section.documentId); next.set("view", "report"); return next; }); }}>查看完整版本：{documents.find(document => document.id === section.documentId)?.title}</button><Markdown text={section.markdown} sessionId={sessionId} openMaterial={openMaterial} figures={documents.find(document => document.id === section.documentId)?.result?.figures ?? noFigures} /><button className="text-button" onClick={() => quote(`请进一步核查以下研究内容（${section.documentId}，第 ${section.line} 行）：\n\n${section.markdown}\n\n`)}>引用并继续核查</button></article>)}</section>}
    {(view === "evidence" || view === "files") && <EvidenceView sessionId={sessionId} materials={result.data.materials} kind={view === "files" ? "files" : "evidence"} openMaterial={openMaterial} />}
    {(view === "evidence" || view === "files") && <ResearchNotebook sessionId={sessionId} evidence={bundle.evidence} openEvidence={openEvidence} openMaterial={openMaterial} active={result.data.run?.status === "running"} mode="research" />}
    {view === "report" && documents.some(document => document.role === "response" || document.kind === "answer") && <details className="report-history"><summary>对话回答与交互记录（不计入正式报告版本）</summary>{documents.filter(document => document.role === "response" || document.kind === "answer").map(document => <button className="delivery-link" key={document.id} onClick={() => select(document.id)}>{document.title}</button>)}</details>}
    <div className="pi-actions pi-export-actions"><button className="button" disabled={file.isPending} onClick={() => file.mutate("json")}>导出完整记录 JSON</button><button className="button" disabled={file.isPending} onClick={() => file.mutate("csv")}>导出证据 CSV</button></div>
    {file.isError && <ErrorNotice message={messageOf(file.error)} />}
  </div></ResultSession>;
}
export function ResearchContext({ value }: { value: ResearchResults }) {
  const labels = { purpose: "研究用途", scope: "研究范围", informationCutoff: "信息截止时间", outputPreference: "输出要求" } as const;
  return <details className="pi-tool pi-context"><summary>研究条件与模型</summary>{Object.entries(value.context).map(([key, text]) => text && <p key={key}><strong>{labels[key as keyof typeof labels] ?? key}：</strong>{key === "informationCutoff" && Number.isFinite(Date.parse(text)) ? new Date(text).toLocaleString() : text}</p>)}<p>模型：{value.model.modelId}（{value.model.source === "trial" ? "平台体验模型" : value.model.providerId}）</p>{value.parentSessionId && <Link className="text-button" to={`/research/${value.parentSessionId}`}>查看关联的原研究</Link>}</details>;
}
