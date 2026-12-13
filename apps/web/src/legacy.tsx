import { useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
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
  const [offset, setOffset] = useState(0), [evidence, setEvidence] = useState<string | null>(null), [kind, setKind] = useState("");
  const detail = useQuery({ queryKey: ["legacy", id, offset, kind], queryFn: () => client.legacyDetail(id, offset, kind || undefined) });
  const download = useMutation({ mutationFn: async (format: "json" | "csv") => downloadBlob(await client.exportLegacy(id, format), `legacy-research.${format}`) });
  if (detail.isPending) return <Loading />;
  if (detail.isError) return <ErrorNotice message={messageOf(detail.error)} />;
  return <article className="pi-page pi-legacy-page"><header className="pi-heading"><div><Link className="text-button" to="/history">返回历史研究</Link><h1>{detail.data.title}</h1><p>{detail.data.question}</p></div><div className="pi-actions"><button className="button" onClick={() => downloadBlob(new Blob([detail.data.reportMarkdown], { type: "text/markdown;charset=utf-8" }), "research.md")}>下载报告</button><button className="button" onClick={() => window.print()}>打印 / PDF</button><button className="button" disabled={download.isPending} onClick={() => download.mutate("json")}>导出完整记录 JSON</button><button className="button" disabled={download.isPending} onClick={() => download.mutate("csv")}>导出证据 CSV</button></div></header>
    {download.isError && <ErrorNotice message={messageOf(download.error)} />}
    <div className="markdown-body pi-report pi-print-report"><ReactMarkdown remarkPlugins={[remarkGfm, legacyReferences]} components={{
      a: ({ href, children }) => href?.startsWith("#evidence:") ? <button className="text-button" onClick={() => setEvidence(href.slice(10))}>{children}</button> : <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>,
      img: ({ alt }) => <span>{alt ? `[图片：${alt}]` : "[图片]"}</span>,
      figure: ({ node }) => { const figureId = node?.properties?.["data-research-figure"] ?? node?.properties?.dataResearchFigure; return typeof figureId === "string" ? <LegacyFigure taskId={id} figureId={figureId} /> : null; },
    }}>{detail.data.reportMarkdown || "该研究尚未生成报告。"}</ReactMarkdown></div>
    {evidence && <Evidence taskId={id} id={evidence} close={() => setEvidence(null)} />}
    <section className="pi-section"><h2>证据与研究记录</h2><label className="field">记录类型<select value={kind} onChange={event => { setKind(event.target.value); setOffset(0); }}><option value="">全部记录</option>{Object.entries(legacyKinds).map(([key, label]) => <option value={key} key={key}>{label}</option>)}</select></label>{detail.data.entities.map(entity => <details className="pi-tool" key={entity.id}><summary>{entity.title} · {legacyKinds[entity.kind] ?? entity.kind}</summary>{entity.url && <a href={entity.url} target="_blank" rel="noopener noreferrer">打开来源</a>}<LegacyFields value={entity.details ?? { content: entity.content }} open={setEvidence} />{entity.kind === "figures" && <LegacyFigure taskId={id} figureId={entity.id} />}</details>)}<div className="pi-actions"><button disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 30))}>上一页</button><button disabled={detail.data.nextOffset === null} onClick={() => setOffset(detail.data.nextOffset!)}>下一页</button></div></section>
  </article>;
}
function Evidence({ taskId, id, close }: { taskId: string; id: string; close: () => void }) {
  const detail = useQuery({ queryKey: ["legacy-evidence", taskId, id], queryFn: () => client.legacyEntity(taskId, id) });
  return <section className="pi-approval"><button className="text-button" onClick={close}>关闭证据</button>{detail.isPending ? <Loading /> : detail.isError ? <ErrorNotice message={messageOf(detail.error)} /> : <><h3>{detail.data.title}</h3>{detail.data.url && <a href={detail.data.url} target="_blank" rel="noopener noreferrer">打开来源</a>}<LegacyFields value={detail.data.details ?? { content: detail.data.content }} /></>}</section>;
}
const legacyKinds: Record<string, string> = { evidence: "来源与证据", claims: "判断与引用", consensus: "共识画像", hypotheses: "非共识假设", assessments: "评审与评分", criteria: "评审标准", research_deliveries: "交付版本", research_plans: "研究计划", conversation_messages: "历史对话", work_runs: "运行记录", sampling_plans: "采样计划", investigations: "验证调查", claim_audits: "证据核查", calculations: "计算记录", figures: "图表" };
const fieldLabels: Record<string, string> = { content: "原始正文", contentMarkdown: "交付正文", summary: "摘要", title: "标题", statement: "判断", subject: "研究对象", publisher: "发布者", publishedAt: "发布日期", retrievedAt: "读取时间", createdAt: "创建时间", updatedAt: "更新时间", dimensions: "评分维度", findings: "评审发现", score: "评分", reason: "依据", label: "维度", passed: "通过标准", suggestedActions: "建议", criteria: "标准", evidenceIds: "支持证据", counterEvidenceIds: "反对证据", evidenceLocations: "引用位置", evidenceId: "证据", quote: "引文", start: "起始位置", end: "结束位置", page: "页码", probability: "概率", status: "状态", mechanism: "机制", divergence: "分歧", falsifier: "证伪条件", prediction: "预测", outcome: "结果", resolutionDate: "检验日期", revision: "修订", version: "版本", taskRevision: "研究修订", sourceGroup: "来源群体", samplingRules: "采样方法", provenance: "评审来源", mode: "评审方式", isolated: "独立评审", message: "内容", role: "角色", type: "类型", question: "问题" };
function LegacyFields({ value, open, field = "" }: { value: unknown; open?: (id: string) => void; field?: string }) {
  if (value === null || value === undefined) return <span className="muted">未记录</span>;
  if (Array.isArray(value)) return <div>{value.map((item, index) => <div className="pi-legacy-field" key={index}><LegacyFields value={item} open={open} field={field} /></div>)}</div>;
  if (typeof value === "object") return <dl className="pi-legacy-fields">{Object.entries(value).filter(([key]) => !["id", "taskId", "ownerId", "contentHash"].includes(key)).map(([key, item]) => <div key={key}><dt>{fieldLabels[key] ?? key}</dt><dd><LegacyFields value={item} open={open} field={key} /></dd></div>)}</dl>;
  if (typeof value === "string" && /evidenceId/i.test(field) && /^[0-9a-f-]{36}$/i.test(value) && open) return <button className="text-button" onClick={() => open(value)}>查看证据 {value.slice(0, 8)}</button>;
  return <span style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{typeof value === "boolean" ? value ? "是" : "否" : String(value)}</span>;
}
function LegacyFigure({ taskId, figureId }: { taskId: string; figureId: string }) {
  const image = useQuery({ queryKey: ["legacy-figure", taskId, figureId], queryFn: () => client.legacyFigure(taskId, figureId) }), [url, setUrl] = useState("");
  useEffect(() => { if (!image.data) return; const value = URL.createObjectURL(image.data); setUrl(value); return () => URL.revokeObjectURL(value); }, [image.data]);
  return image.isPending ? <Loading label="正在读取图表…" /> : image.isError ? <ErrorNotice message={messageOf(image.error)} /> : url ? <img className="pi-figure" src={url} alt="历史研究图表" /> : null;
}
