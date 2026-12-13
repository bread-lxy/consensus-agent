import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { client } from "./api";
import { materialDate } from "./material-display";
import type { ResultFigure } from "@consensus/web-client";
import "./materials.css";

/** 复用原 ReportFigure 的图像、说明、原尺寸和数据依据布局。 */
export function ReportFigure({ sessionId, materialId, title, openMaterial, data }: { sessionId: string; materialId: string; title?: string; openMaterial?: (id: string, line?: number) => void; data?: ResultFigure | null }) {
  const [imageUrl, setImageUrl] = useState<string>(), [expanded, setExpanded] = useState(false);
  const query = useQuery({ queryKey: ["research-figure", sessionId, materialId], staleTime: Infinity, retry: 1,
    queryFn: async ({ signal }) => {
      const material = await client.material(sessionId, materialId, 1, 40, signal);
      if (!material.file || !/^image\/(png|jpeg|webp|gif)$/.test(material.file.mediaType)) throw new Error("材料不是可预览图像。");
      const image = await client.download(sessionId, materialId, signal);
      return { material, image };
    },
  });
  const basis = useQuery({ queryKey: ["figure-basis", sessionId, materialId], enabled: expanded && Boolean(query.data), staleTime: Infinity,
    queryFn: async ({ signal }) => Promise.all((query.data?.material.references ?? []).map(async id => {
      const material = await client.material(sessionId, id, 1, 200, signal);
      const text = material.kind === "calculation" ? await client.materialText(sessionId, id, signal) : undefined;
      let code: string | undefined, logs: string | undefined;
      if (text) { try { const value = JSON.parse(text); code = typeof value.code === "string" ? value.code : undefined; logs = typeof value.logs === "string" ? value.logs : undefined; } catch { /* 原记录仍可通过材料入口读取。 */ } }
      return { material, code, logs };
    })),
  });
  useEffect(() => { if (!query.data) return; const url = URL.createObjectURL(query.data.image); setImageUrl(url); return () => URL.revokeObjectURL(url); }, [query.data]);
  if (query.isError) return <figure className="report-figure report-figure-unavailable"><figcaption>图表暂时无法读取，正文与原始证据仍可查看。{openMaterial && <button className="text-button" onClick={() => openMaterial(materialId)}>查看材料 {materialId}</button>}</figcaption></figure>;
  if (!query.data) return <figure className="report-figure"><figcaption role="status">正在读取研究图表…</figcaption></figure>;
  const figure = query.data.material;
  // 指定报告版本时读取该版本的数据；材料抽屉读取当前会话最新保存的图表说明。
  const recorded = data === undefined ? figure.figure : data;
  const sources = [...new Set([...(recorded?.evidenceIds ?? []), ...(recorded?.points ?? []).flatMap(point => point.evidenceIds)])];
  return <figure className="report-figure">
    {imageUrl && <img src={imageUrl} alt={title || figure.title} loading="lazy" />}
    <figcaption>
      {imageUrl && <a className="text-link report-figure-expand" href={imageUrl} target="_blank" rel="noreferrer">查看原始尺寸</a>}
      <span>期间：{recorded?.period ?? "未提供"} · 单位：{recorded?.unit ?? "未提供"}</span>
      <span>{title || figure.title} · 保存于 {materialDate(figure.created_at)}</span>
      <FigureEvidenceRefs ids={sources} open={openMaterial} label="来源" />
      {openMaterial && <div className="evidence-refs"><span>来源与计算：</span>{figure.references?.map(id => <button className="text-button" key={id} onClick={() => openMaterial(id)}>{id}</button>)}<button className="text-button" onClick={() => openMaterial(materialId)}>查看图表材料</button>{data === undefined && figure.figure?.noteId && <button className="text-button" onClick={() => openMaterial(figure.figure!.noteId)}>查看数据说明</button>}</div>}
    </figcaption>
    <details className="research-record-details" open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}><summary>查看图表数据与计算依据</summary>
      {/* 原 ReportFigure 的逐点数据表：每行保留数值与该点的材料引用。 */}
      {recorded?.points?.length ? <div className="research-table-scroll">
        <table aria-label="图表逐点数据"><thead><tr><th>项目</th><th>数值（{recorded.unit ?? "单位未提供"}）</th><th>来源</th></tr></thead>
          <tbody>{recorded.points.map((point, index) => <tr key={`${index}:${point.label}`}><th scope="row">{point.label}</th><td>{point.value ?? "未提供"}</td><td><FigureEvidenceRefs ids={point.evidenceIds} open={openMaterial} /></td></tr>)}</tbody>
        </table>
      </div> : <p className="muted">尚未保存逐点数值与证据记录。</p>}
      {basis.isPending ? <p role="status">正在读取计算依据…</p> : basis.isError ? <p role="alert">计算依据暂时无法读取。<button className="text-button" onClick={() => void basis.refetch()}>重试</button></p> : basis.data?.length ? <><div className="research-table-scroll"><table><thead><tr><th>项目</th><th>输入与来源</th><th>保存时间</th></tr></thead><tbody>{basis.data.map(({ material }) => <tr key={material.material_id}><th scope="row">{openMaterial ? <button className="text-button" onClick={() => openMaterial(material.material_id)}>{material.title}</button> : material.title}</th><td>{material.references?.length ? material.references.map(id => openMaterial ? <button className="text-button" key={id} onClick={() => openMaterial(id)}>{id}</button> : <span key={id}>{id} </span>) : "未记录关联材料"}</td><td>{materialDate(material.created_at)}</td></tr>)}</tbody></table></div>{basis.data.map(item => <div key={item.material.material_id}>{item.code && <details><summary>{item.material.title}：计算代码</summary><pre>{item.code}</pre></details>}{item.logs && <details><summary>计算输出与数据</summary><pre>{item.logs}</pre></details>}</div>)}</> : <p className="muted">此图表尚未登记数据与计算依据。</p>}
    </details>
  </figure>;
}

function FigureEvidenceRefs({ ids, open, label }: { ids: string[]; open?: (id: string, line?: number) => void; label?: string }) {
  if (!ids.length) return <span className="muted">{label ? `${label}：` : ""}未提供</span>;
  return <div className="evidence-refs">{label && <span>{label}</span>}{[...new Set(ids)].map(id => open ? <button key={id} type="button" className="evidence-ref" onClick={() => open(id)}>材料 {id}</button> : <span key={id} className="evidence-ref">材料 {id}</span>)}</div>;
}
