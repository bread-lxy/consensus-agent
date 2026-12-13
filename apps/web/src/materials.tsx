import { useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { client } from "./api";
import { downloadBlob, ErrorNotice, Loading, Markdown } from "./components";
import { messageOf } from "./model";

const labels = { source: "原始来源", search: "搜索记录", note: "研究笔记", calculation: "计算记录", artifact: "计算文件" };
export function Materials({ sessionId, selected, line, select, busy }: { sessionId: string; selected: string | null; line: number; select: (id: string | null, line?: number) => void; busy: boolean }) {
  const [query, setQuery] = useState(""), [offset, setOffset] = useState(0);
  const rows = useQuery({ queryKey: ["materials", sessionId, query, offset], queryFn: () => client.materials(sessionId, { query, offset }), refetchInterval: busy ? 5000 : false });
  return selected ? <Material key={`${selected}:${line}`} sessionId={sessionId} materialId={selected} initialLine={line} select={select} /> : <>
    <label className="field">搜索材料<input value={query} onChange={event => { setQuery(event.target.value); setOffset(0); }} placeholder="标题、正文或材料 ID" /></label>
    {rows.isPending ? <Loading /> : rows.isError ? <ErrorNotice message={messageOf(rows.error)} /> : <>
      <p className="muted">{rows.data.total} 份材料</p>{rows.data.matches.map(item => <button className="pi-material-row" key={item.material_id} onClick={() => select(item.material_id, item.line)}><span>{item.material_id} · {labels[item.kind]}</span><strong>{item.title}</strong><small>{item.excerpt}</small></button>)}
      <div className="pi-actions"><button disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 20))}>上一页</button><button disabled={rows.data.next_offset === null} onClick={() => setOffset(rows.data.next_offset!)}>下一页</button></div>
    </>}
  </>;
}
function Material({ sessionId, materialId, initialLine, select }: { sessionId: string; materialId: string; initialLine: number; select: (id: string | null, line?: number) => void }) {
  const [line, setLine] = useState(initialLine);
  const content = useQuery({ queryKey: ["material", sessionId, materialId, line], queryFn: () => client.material(sessionId, materialId, line) });
  const file = useMutation({ mutationFn: async () => downloadBlob(await client.download(sessionId, materialId), content.data?.file?.name ?? `${materialId}.${content.data?.kind === "note" ? "md" : "txt"}`) });
  return <><button className="text-button" onClick={() => select(null)}>返回材料列表</button>{content.isPending ? <Loading /> : content.isError ? <ErrorNotice message={messageOf(content.error)} retry={() => setLine(1)} /> : <>
    <h3>{content.data.title}</h3><p className="muted">{content.data.citation}</p>
    <dl className="pi-material-meta">{[["作者", content.data.author], ["发布日期", content.data.published_at], ["读取时间", content.data.retrieved_at], ["提取方式", content.data.extraction], ["正文范围", content.data.indexed_text === "preview" && content.data.read_scope !== "full_file" ? "文件摘要；完整内容请下载文件" : "已保存正文"]].map(([label, value]) => value && <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    {content.data.url && <a className="text-button" href={content.data.url} target="_blank" rel="noopener noreferrer">打开原始来源</a>}
    <button className="button" disabled={file.isPending} onClick={() => file.mutate()}>下载 {content.data.file?.name ?? "完整正文"}</button>
    {content.data.file && /^image\/(png|jpeg|webp|gif)$/.test(content.data.file.mediaType) && <MaterialImage sessionId={sessionId} materialId={materialId} title={content.data.title} />}
    {content.data.warnings?.map(value => <p className="pi-notice" key={value}>{value}</p>)}
    {content.data.kind === "note" && <Markdown text={content.data.lines.map(value => value.text).join("\n")} openMaterial={select} />}
    <pre className="pi-material-content">{content.data.lines.map(value => `${value.line}${value.page ? `（第 ${value.page} 页）` : ""}  ${value.text}`).join("\n")}</pre>
    {!!content.data.references?.length && <div className="pi-actions">关联材料：{content.data.references.map(id => <button className="text-button" key={id} onClick={() => select(id)}>{id}</button>)}</div>}
    <div className="pi-actions"><button disabled={line <= 1} onClick={() => setLine(Math.max(1, line - 40))}>上一段</button><button disabled={content.data.next_line === null} onClick={() => setLine(content.data.next_line!)}>下一段</button></div>
  </>}{file.isError && <ErrorNotice message={messageOf(file.error)} />}</>;
}
export function MaterialImage({ sessionId, materialId, title }: { sessionId: string; materialId: string; title: string }) {
  const image = useQuery({ queryKey: ["material-image", sessionId, materialId], queryFn: () => client.download(sessionId, materialId) });
  const [url, setUrl] = useState("");
  useEffect(() => { if (!image.data) return; const value = URL.createObjectURL(image.data); setUrl(value); return () => URL.revokeObjectURL(value); }, [image.data]);
  return image.isPending ? <Loading label="正在读取图片…" /> : image.isError ? <ErrorNotice message={messageOf(image.error)} /> : url ? <img className="pi-figure" src={url} alt={title} /> : null;
}
