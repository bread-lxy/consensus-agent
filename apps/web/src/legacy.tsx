import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { client } from "./api";
import { downloadBlob, ErrorNotice, Loading } from "./components";
import { messageOf, statusLabels } from "./model";
import { legacyReferences } from "./legacy-markdown";

export function LegacyResearch() { const { taskId } = useParams(); return taskId ? <LegacyDetail key={taskId} id={taskId} /> : <LegacyList />; }
function LegacyList() {
  const [offset, setOffset] = useState(0);
  const items = useQuery({ queryKey: ["legacy-list", offset], queryFn: () => client.legacyResearch(offset) });
  return <section className="pi-page"><span className="eyebrow">已有资料</span><h1>历史研究</h1><p className="muted">旧研究保留报告、证据和图表，可只读查看。</p>{items.isPending ? <Loading /> : items.isError ? <ErrorNotice message={messageOf(items.error)} /> : <><div className="pi-list">{items.data.items.map(item => <Link className="pi-list-item" to={`/history/${item.id}`} key={item.id}><div><h2>{item.title}</h2><span className="muted">{statusLabels[item.status] ?? item.status} · {new Date(item.createdAt).toLocaleString()}</span></div></Link>)}</div>{!items.data.items.length && <p className="pi-empty">没有历史研究记录。</p>}<div className="pi-actions"><button disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 30))}>上一页</button><button disabled={items.data.nextOffset === null} onClick={() => setOffset(items.data.nextOffset!)}>下一页</button></div></>}</section>;
}
function LegacyDetail({ id }: { id: string }) {
  const [offset, setOffset] = useState(0), [evidence, setEvidence] = useState<string | null>(null);
  const detail = useQuery({ queryKey: ["legacy", id, offset], queryFn: () => client.legacyDetail(id, offset) });
  if (detail.isPending) return <Loading />;
  if (detail.isError) return <ErrorNotice message={messageOf(detail.error)} />;
  return <article className="pi-page"><header className="pi-heading"><div><Link className="text-button" to="/history">返回历史研究</Link><h1>{detail.data.title}</h1><p>{detail.data.question}</p></div><button className="button" onClick={() => downloadBlob(new Blob([detail.data.reportMarkdown], { type: "text/markdown;charset=utf-8" }), "research.md")}>下载报告</button></header>
    <div className="markdown-body pi-report"><ReactMarkdown remarkPlugins={[remarkGfm, legacyReferences]} components={{
      a: ({ href, children }) => href?.startsWith("#evidence:") ? <button className="text-button" onClick={() => setEvidence(href.slice(10))}>{children}</button> : <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>,
      img: ({ alt }) => <span>{alt ? `[图片：${alt}]` : "[图片]"}</span>,
      figure: ({ node }) => { const figureId = node?.properties?.["data-research-figure"] ?? node?.properties?.dataResearchFigure; return typeof figureId === "string" ? <LegacyFigure taskId={id} figureId={figureId} /> : null; },
    }}>{detail.data.reportMarkdown || "该研究尚未生成报告。"}</ReactMarkdown></div>
    {evidence && <Evidence taskId={id} id={evidence} close={() => setEvidence(null)} />}
    <section className="pi-section"><h2>证据与研究记录</h2>{detail.data.entities.map(entity => <details className="pi-tool" key={entity.id}><summary>{entity.title} · {entity.kind}</summary>{entity.url && <a href={entity.url} target="_blank" rel="noopener noreferrer">打开来源</a>}<pre>{entity.content}</pre>{entity.kind === "figures" && <LegacyFigure taskId={id} figureId={entity.id} />}</details>)}<div className="pi-actions"><button disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 30))}>上一页</button><button disabled={detail.data.nextOffset === null} onClick={() => setOffset(detail.data.nextOffset!)}>下一页</button></div></section>
  </article>;
}
function Evidence({ taskId, id, close }: { taskId: string; id: string; close: () => void }) {
  const detail = useQuery({ queryKey: ["legacy-evidence", taskId, id], queryFn: () => client.legacyEntity(taskId, id) });
  return <section className="pi-approval"><button className="text-button" onClick={close}>关闭证据</button>{detail.isPending ? <Loading /> : detail.isError ? <ErrorNotice message={messageOf(detail.error)} /> : <><h3>{detail.data.title}</h3>{detail.data.url && <a href={detail.data.url} target="_blank" rel="noopener noreferrer">打开来源</a>}<pre className="pi-material-content">{detail.data.content}</pre></>}</section>;
}
function LegacyFigure({ taskId, figureId }: { taskId: string; figureId: string }) {
  const image = useQuery({ queryKey: ["legacy-figure", taskId, figureId], queryFn: () => client.legacyFigure(taskId, figureId) }), [url, setUrl] = useState("");
  useEffect(() => { if (!image.data) return; const value = URL.createObjectURL(image.data); setUrl(value); return () => URL.revokeObjectURL(value); }, [image.data]);
  return image.isPending ? <Loading label="正在读取图表…" /> : image.isError ? <ErrorNotice message={messageOf(image.error)} /> : url ? <img className="pi-figure" src={url} alt="历史研究图表" /> : null;
}
