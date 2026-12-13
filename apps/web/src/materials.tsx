import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import * as Dialog from "@radix-ui/react-dialog";
import { ArrowUpRight, Copy, Download, Search, X } from "lucide-react";
import type { MaterialDescription } from "@consensus/web-client";
import { client } from "./api";
import { downloadBlob, ErrorNotice, Loading, Markdown } from "./components";
import { messageOf } from "./model";
import { materialDate, materialLabels, materialType, sourceGroup } from "./material-display";
import { ReportFigure } from "./ReportFigure";
import "./materials.css";
const noFigures: [] = [];

export function Materials({ sessionId, selected, line, select, busy }: { sessionId: string; selected: string | null; line: number; select: (id: string | null, line?: number) => void; busy: boolean }) {
  const [query, setQuery] = useState(""), [offset, setOffset] = useState(0), [kind, setKind] = useState<MaterialDescription["kind"] | "">("");
  const rows = useQuery({ queryKey: ["materials", sessionId, query, kind, offset], queryFn: () => client.materials(sessionId, { query, kind: kind || undefined, offset }), refetchInterval: busy ? 5000 : false });
  return <>
    <div className="list-toolbar"><label className="search-field"><Search size={16} /><span className="sr-only">搜索材料</span><input value={query} onChange={event => { setQuery(event.target.value); setOffset(0); }} placeholder="标题、正文或材料 ID" /></label><label className="filter-select"><span className="sr-only">材料类型</span><select value={kind} onChange={event => { setKind(event.target.value as typeof kind); setOffset(0); }}><option value="">全部材料</option>{Object.entries(materialLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label></div>
    {rows.isPending ? <Loading /> : rows.isError ? <ErrorNotice message={messageOf(rows.error)} retry={() => void rows.refetch()} /> : <><p className="muted">{rows.data.total} 份材料</p><div className="evidence-list">{rows.data.matches.map(item => <button className="evidence-row" key={item.material_id} onClick={() => select(item.material_id, item.line)}><span className="evidence-number">{item.material_id}</span><div className="evidence-row-body"><div className="evidence-row-meta"><span>{item.author || sourceGroup(item)}</span><span>{materialType(item)}</span></div><h3>{item.title}</h3><p>{item.excerpt}</p><span className="row-meta">发布 {materialDate(item.published_at)} · 读取 {materialDate(item.retrieved_at ?? item.created_at)}</span></div><ArrowUpRight size={16} /></button>)}</div><div className="pi-actions"><button disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 20))}>上一页</button><button disabled={rows.data.next_offset === null} onClick={() => setOffset(rows.data.next_offset!)}>下一页</button></div></>}
    {selected && <EvidenceReader key={`${selected}:${line}`} sessionId={sessionId} materialId={selected} initialLine={line} select={select} close={() => select(null)} />}
  </>;
}

/** 原 EvidenceReader 抽屉保留 Radix 的焦点、Esc 和背景交互管理。 */
export function EvidenceReader({ sessionId, materialId, initialLine = 1, select, close }: { sessionId: string; materialId: string; initialLine?: number; select: (id: string, line?: number) => void; close: () => void; }) {
  const [line, setLine] = useState(initialLine), [numbered, setNumbered] = useState(initialLine > 1);
  const origin = useRef<HTMLElement | null>(document.activeElement instanceof HTMLElement ? document.activeElement : null);
  const content = useQuery({ queryKey: ["material", sessionId, materialId, line], queryFn: ({ signal }) => client.material(sessionId, materialId, line, 40, signal) });
  const full = useQuery({ queryKey: ["material-text", sessionId, materialId], queryFn: ({ signal }) => client.materialText(sessionId, materialId, signal) });
  const item = content.data;
  const file = useMutation({ mutationFn: async () => downloadBlob(await client.download(sessionId, materialId), item?.file?.name ?? `${materialId}.${item?.kind === "note" ? "md" : "txt"}`) });
  const copy = useMutation({ mutationFn: async () => { if (full.data === undefined) throw new Error("完整正文尚未读取。"); await navigator.clipboard.writeText(full.data); } });
  useEffect(() => { if (numbered && content.data) document.getElementById(`material-line-${materialId}-${line}`)?.scrollIntoView?.({ block: "center" }); }, [numbered, line, materialId, content.data]);
  return <Dialog.Root open onOpenChange={open => { if (!open) close(); }}><Dialog.Portal><Dialog.Overlay className="dialog-overlay" /><Dialog.Content className="evidence-sheet" onCloseAutoFocus={event => { event.preventDefault(); origin.current?.focus(); }}>
    <header className="sheet-header"><div><span className="eyebrow">{item?.kind === "source" ? "证据原文" : "研究材料"}</span><Dialog.Title>{item?.title ?? "正在读取材料…"}</Dialog.Title><Dialog.Description>{item?.author || (item ? sourceGroup(item) : "") || materialId} · 读取于 {materialDate(item?.retrieved_at ?? item?.created_at)}</Dialog.Description></div><Dialog.Close asChild><button type="button" className="icon-button" aria-label="关闭材料"><X size={19} /></button></Dialog.Close></header>
    <div className="sheet-body"><button className="text-button" onClick={close}>返回材料列表</button>
      {content.isPending ? <Loading label="正在读取原文…" /> : content.isError ? <ErrorNotice message={messageOf(content.error)} retry={() => void content.refetch()} /> : item && <>
        <dl className="source-details"><div><dt>发布时间</dt><dd>{materialDate(item.published_at)}</dd></div><div><dt>资料类型</dt><dd>{materialType(item)}</dd></div><div><dt>发布者</dt><dd>{item.publisher || "未标注"}</dd></div><div><dt>研究用途</dt><dd>{item.purpose ? ({ sampling: "共识采样", directed: "定向查证", counter_evidence: "反证调查" })[item.purpose] : "未标注"}</dd></div><div><dt>来源分组</dt><dd>{item.source_group || "未标注"}</dd></div><div><dt>来源域名</dt><dd>{sourceGroup(item) || "未记录来源域名"}</dd></div><div><dt>提取方式</dt><dd>{item.extraction || "未记录"}</dd></div><div><dt>正文范围</dt><dd>{item.indexed_text === "preview" && item.read_scope !== "full_file" ? "已保存摘要，原始文件可下载" : "已保存正文"}</dd></div>{item.total_pages !== undefined && <div><dt>原文页数</dt><dd>{item.total_pages}</dd></div>}</dl>
        {item.url && <a className="source-url" href={item.url} target="_blank" rel="noopener noreferrer">{item.url}<ArrowUpRight size={15} /></a>}
        {full.data && <details className="source-excerpt" open={full.data.length <= 320}><summary>摘录</summary><blockquote><Markdown text={full.data.slice(0, 320) + (full.data.length > 320 ? "…" : "")} openMaterial={select} /></blockquote></details>}
        <div className="section-heading"><h3>保存的原文</h3><div className="pi-actions"><button type="button" className="text-button" disabled={full.data === undefined || copy.isPending} onClick={() => copy.mutate()}><Copy size={14} />复制全文</button><button className="text-button" disabled={file.isPending} onClick={() => file.mutate()}><Download size={14} />下载 {item.file?.name ?? "完整正文"}</button></div></div>
        {copy.isSuccess && <p role="status">已复制完整原文</p>}{copy.isError && <ErrorNotice message="未能复制，请选择原文或下载完整正文。" />}{file.isError && <ErrorNotice message={messageOf(file.error)} />}
        {item.warnings?.map(value => <p className="pi-notice" key={value}>{value}</p>)}
        {item.file && /^image\/(png|jpeg|webp|gif)$/.test(item.file.mediaType) && <ReportFigure sessionId={sessionId} materialId={materialId} title={item.title} openMaterial={select} />}
        <div className="pi-actions material-reading-modes"><button className="text-button" aria-pressed={!numbered} onClick={() => setNumbered(false)}>阅读全文</button><button className="text-button" aria-pressed={numbered} onClick={() => setNumbered(true)}>查看引用行号</button></div>
        {numbered ? <><div className="source-content pi-material-content">{item.lines.map(value => <div id={`material-line-${materialId}-${value.line}`} key={value.line} className={value.line === initialLine ? "material-highlight" : undefined}><span className="material-line-number">{value.line}{value.page ? `（第 ${value.page} 页）` : ""}</span> {value.text}</div>)}</div><div className="pi-actions"><button disabled={line <= 1} onClick={() => setLine(Math.max(1, line - 40))}>上一段</button><button disabled={item.next_line === null} onClick={() => setLine(item.next_line!)}>下一段</button></div></> : full.isPending ? <Loading label="正在读取完整正文…" /> : full.isError ? <ErrorNotice message={messageOf(full.error)} retry={() => void full.refetch()} /> : item.kind === "source" || item.kind === "note" ? <div className="material-document"><Markdown text={full.data ?? ""} openMaterial={select} sessionId={sessionId} figures={item.kind === "note" ? item.result?.figures ?? noFigures : undefined} /></div> : <pre className="source-content">{full.data || "此材料尚未保存完整正文。"}</pre>}
        {!!item.references?.length && <div className="evidence-refs"><span>关联材料：</span>{item.references.map(id => <button className="text-button" key={id} onClick={() => select(id)}>{id}</button>)}</div>}
        <details className="technical-details"><summary>来源记录</summary><dl><dt>内容指纹</dt><dd>{item.sha256 || "未提供"}</dd><dt>材料编号</dt><dd>{item.material_id}</dd><dt>保存时间</dt><dd>{materialDate(item.created_at)}</dd></dl></details>
      </>}
    </div>
  </Dialog.Content></Dialog.Portal></Dialog.Root>;
}
export function MaterialImage(props: { sessionId: string; materialId: string; title: string }) { return <ReportFigure {...props} />; }
