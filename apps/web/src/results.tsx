import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { BookOpen, FileText, GitBranch, Search, ShieldCheck, FlaskConical } from "lucide-react";
import type { ResearchResults, ResearchSection } from "@consensus/web-client";
import { client } from "./api";
import { downloadBlob, ErrorNotice, Loading, Markdown } from "./components";
import { messageOf } from "./model";

const views = { overview: "研究总览", report: "报告与版本", evidence: "证据与来源", consensus: "主要观点与分歧", hypotheses: "待验证判断", revisions: "核查结果", files: "计算与文件" };
type View = keyof typeof views;
export function ResultPanel({ sessionId, title, selected, select, openMaterial, quote }: {
  sessionId: string; title: string; selected: string; select: (id: string) => void;
  openMaterial: (id: string, line?: number) => void; quote: (text: string) => void;
}) {
  const result = useQuery({ queryKey: ["results", sessionId], queryFn: () => client.results(sessionId) });
  const navigate = useNavigate(), [params, setParams] = useSearchParams();
  const view = (Object.hasOwn(views, params.get("view") ?? "") ? params.get("view") : "overview") as View;
  const show = (value: View) => setParams(previous => { const next = new URLSearchParams(previous); next.set("view", value); return next; });
  const content = useRef<HTMLDivElement>(null), [selection, setSelection] = useState("");
  // 报告只读取后端整理的回答和笔记。来源文件通过材料接口读取提取后的正文。
  const documents = result.data?.documents ?? [];
  const current = documents.find(document => document.id === selected) ?? documents.findLast(document => document.kind === "answer") ?? documents.at(-1);
  const text = current?.markdown ?? "";
  const evidence = result.data?.materials.filter(material => material.kind === "source" || material.kind === "search") ?? [];
  const files = result.data?.materials.filter(material => material.kind === "calculation" || material.kind === "artifact") ?? [];
  const selectedAnswer = current?.kind === "answer" ? current : documents.findLast(document => document.kind === "answer");
  const sections = (result.data?.sections ?? []).filter(section => section.documentId === selectedAnswer?.id || documents.some(document => document.id === section.documentId && document.kind === "note"));
  const grouped = (category: ResearchSection["category"]) => sections.filter(section => section.category === category);
  const file = useMutation({ mutationFn: async (format: "markdown" | "json" | "csv") => {
    const blob = format === "markdown" && current?.kind === "note" ? new Blob([text], { type: "text/markdown;charset=utf-8" }) : await client.exportResearch(sessionId, format, current?.messageId);
    downloadBlob(blob, format === "markdown" ? `${title.slice(0, 80)}.md` : format === "json" ? "research.json" : "evidence.csv");
  } });
  useEffect(() => setSelection(""), [current?.id, view]);
  if (result.isPending) return <Loading />;
  if (result.isError) return <ErrorNotice message={messageOf(result.error)} retry={() => void result.refetch()} />;
  const cards = [
    { id: "report", icon: FileText, description: `${documents.length} 个回答与笔记版本`, action: "查看报告" },
    { id: "evidence", icon: BookOpen, description: `${evidence.length} 份来源与搜索记录`, action: "查看证据" },
    { id: "consensus", icon: GitBranch, description: `${grouped("consensus").length} 个观点与分歧章节`, action: "查看主要观点" },
    { id: "hypotheses", icon: FlaskConical, description: `${grouped("hypotheses").length} 个待验证章节`, action: "查看待验证判断" },
    { id: "revisions", icon: ShieldCheck, description: `${grouped("revisions").length} 个核查与局限章节`, action: "查看核查结果" },
    { id: "files", icon: Search, description: `${files.length} 份计算记录与文件`, action: "查看计算与文件" },
  ] as const;
  return <div className="pi-results">
    <nav className="artifact-navigation" aria-label="研究结果分区">{Object.entries(views).map(([key, label]) => <button key={key} aria-current={view === key ? "page" : undefined} onClick={() => show(key as View)}>{label}</button>)}</nav>
    <ResearchContext value={result.data} />
    <div className="pi-actions pi-result-actions"><button className="text-button" onClick={() => navigate("/new", { state: { parentSessionId: sessionId, context: `关联研究：${title}\n${text.slice(0, 10000)}` } })}>新建关联研究</button></div>
    {view === "overview" && <section className="artifact-overview" aria-label="研究总览"><div className="overview-grid">
      <article className="overview-card overview-card-wide"><span className="eyebrow">当前研究结果</span><h3>{title}</h3>{text ? <div className="pi-report-preview"><Markdown text={text.slice(0, 700)} openMaterial={openMaterial} /></div> : <p className="muted">研究回答和保存的笔记将出现在这里。研究过程中可以先查看已取得的证据。</p>}<button className="text-button" disabled={!current} onClick={() => show("report")}>阅读完整报告</button></article>
      {cards.map(card => <article className="overview-card" key={card.id}><header><span className="overview-card-icon"><card.icon size={20} /></span><h3>{views[card.id]}</h3></header><p>{card.description}</p><button className="text-button" onClick={() => show(card.id)}>{card.action}</button></article>)}
    </div></section>}
    {view === "report" && (!current ? <p className="pi-empty">尚未生成研究回答或笔记。</p> : <>
      <label className="field">结果与版本<select value={current.id} onChange={event => select(event.target.value)}>{documents.map(document => <option value={document.id} key={document.id}>{document.title}{document.createdAt ? ` · ${new Date(document.createdAt).toLocaleString()}` : ""}</option>)}</select></label>
      <div className="pi-actions pi-export-actions"><button className="button" disabled={!text || file.isPending} onClick={() => file.mutate("markdown")}>下载 Markdown</button><button className="button" disabled={!text} onClick={() => window.print()}>打印 / PDF</button></div>
      <p className="muted">选中正文后，可以引用原文继续提问。PDF 使用浏览器打印中的“保存为 PDF”。</p>
      {!!selection && <div className="pi-actions pi-quote-actions">{["解释", "核查", "修改"].map(action => <button className="button" key={action} onClick={() => quote(`请${action}以下内容（${current.title}，${current.id}）：\n\n${selection.split("\n").map(line => `> ${line}`).join("\n")}\n\n`)}>{action}选中内容</button>)}</div>}
      <div className="pi-print-report" ref={content} onMouseUp={event => {
        if (event.target instanceof Element && event.target.closest("button,a")) return;
        const range = window.getSelection();
        setSelection(range && range.rangeCount && content.current?.contains(range.getRangeAt(0).commonAncestorContainer) ? range.toString().trim().slice(0, 6000) : "");
      }}><h2>{title}</h2><p className="muted">{current.title}</p><Markdown text={text} openMaterial={openMaterial} />
        <section className="pi-source-index"><h3>材料索引（{result.data.materials.length}）</h3>{result.data.materials.map(material => <p key={material.material_id}><button className="text-button" onClick={() => openMaterial(material.material_id)}>{material.material_id} · {material.title}</button>{material.url && <> · <a href={material.url} target="_blank" rel="noopener noreferrer">原始来源</a></>}</p>)}</section>
      </div>
    </>)}
    {(view === "consensus" || view === "hypotheses" || view === "revisions") && <section className="pi-result-sections"><h3>{views[view]}</h3><p className="muted">以下为所选回答与研究笔记中对应章节的原文。</p>{grouped(view).length ? grouped(view).map(section => <article className="overview-card" key={section.id}><button className="text-button" onClick={() => { setParams(previous => { const next = new URLSearchParams(previous); next.set("result", section.documentId); next.set("view", "report"); return next; }); }}>查看完整版本：{documents.find(document => document.id === section.documentId)?.title}</button><Markdown text={section.markdown} openMaterial={openMaterial} /><button className="text-button" onClick={() => quote(`请进一步核查以下研究内容（${section.documentId}，第 ${section.line} 行）：\n\n${section.markdown}\n\n`)}>引用并继续核查</button></article>) : <p className="pi-empty">当前回答和笔记尚未包含这一部分的独立章节。完整内容可以在“报告与版本”中查看。</p>}</section>}
    {(view === "evidence" || view === "files") && <section><h3>{views[view]}</h3>{(view === "evidence" ? evidence : files).map(material => <article className="overview-card pi-evidence-card" key={material.material_id}><h4>{material.title}</h4><p className="muted">{material.material_id}{material.author ? ` · ${material.author}` : ""}{material.published_at ? ` · ${material.published_at}` : ""}</p><div className="pi-actions"><button className="text-button" onClick={() => openMaterial(material.material_id)}>查看{material.kind === "source" ? "来源正文" : "完整记录"}</button>{material.url && <a className="text-button" href={material.url} target="_blank" rel="noopener noreferrer">原始来源</a>}</div></article>)}{!(view === "evidence" ? evidence : files).length && <p className="pi-empty">尚未保存相关材料。</p>}</section>}
    <div className="pi-actions pi-export-actions"><button className="button" disabled={file.isPending} onClick={() => file.mutate("json")}>导出完整记录 JSON</button><button className="button" disabled={file.isPending} onClick={() => file.mutate("csv")}>导出证据 CSV</button></div>
    {file.isError && <ErrorNotice message={messageOf(file.error)} />}
  </div>;
}
export function ResearchContext({ value }: { value: ResearchResults }) {
  const labels = { purpose: "研究用途", scope: "研究范围", informationCutoff: "信息截止时间", outputPreference: "输出要求" } as const;
  return <details className="pi-tool pi-context"><summary>研究条件与模型</summary>{Object.entries(value.context).map(([key, text]) => text && <p key={key}><strong>{labels[key as keyof typeof labels] ?? key}：</strong>{key === "informationCutoff" && Number.isFinite(Date.parse(text)) ? new Date(text).toLocaleString() : text}</p>)}<p>模型：{value.model.modelId}（{value.model.source === "trial" ? "平台体验模型" : value.model.providerId}）</p>{value.parentSessionId && <Link className="text-button" to={`/research/${value.parentSessionId}`}>查看关联的原研究</Link>}</details>;
}
