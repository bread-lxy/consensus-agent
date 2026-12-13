import type { MaterialDescription } from "@consensus/web-client";
import { ArrowUpRight, Search } from "lucide-react";
import { useMemo, useState } from "react";
import { materialDate, materialLabels, materialType, sourceGroup } from "./material-display";

/** 原 ResearchViews.EvidenceView 的列表、筛选与行结构；只转换 Pi 的真实材料字段。 */
export function EvidenceView({ materials, openMaterial, kind = "evidence" }: { materials: MaterialDescription[]; openMaterial: (id: string, line?: number) => void; kind?: "evidence" | "files"; }) {
  const [search, setSearch] = useState("");
  const [scope, setScope] = useState("all"), [group, setGroup] = useState("all");
  const source = useMemo(() => materials.filter(item => kind === "files" ? item.kind === "artifact" || item.kind === "calculation" : item.kind === "source" || item.kind === "search"), [materials, kind]);
  const groups = new Set(source.map(sourceGroup).filter(Boolean));
  const rows = source.filter(item => `${item.title} ${item.author ?? ""} ${item.url ?? ""} ${item.material_id}`.toLocaleLowerCase().includes(search.toLocaleLowerCase()) && (scope === "all" || item.kind === scope) && (group === "all" || sourceGroup(item) === group));
  return <div className="tab-page"><header className="content-heading"><div><h2>{kind === "files" ? "计算与文件" : "公开证据"}</h2><p>{source.length} 份材料{kind === "evidence" && <> · {groups.size} 个来源域名</>}</p></div></header>
    <div className="list-toolbar"><label className="search-field"><Search size={16} /><span className="sr-only">搜索证据</span><input placeholder="搜索标题、作者、来源或材料 ID" value={search} onChange={event => setSearch(event.target.value)} /></label>
      <label className="filter-select"><span className="sr-only">材料类型筛选</span><select value={scope} onChange={event => setScope(event.target.value)}><option value="all">全部资料</option>{[...new Set(source.map(item => item.kind))].map(value => <option key={value} value={value}>{materialLabels[value]}</option>)}</select></label>
      {groups.size > 0 && <label className="filter-select"><span className="sr-only">来源分组筛选</span><select value={group} onChange={event => setGroup(event.target.value)}><option value="all">全部来源</option>{[...groups].sort().map(value => <option value={value} key={value}>{value}</option>)}</select></label>}
    </div>{!rows.length ? <div className="empty-state"><h3>{source.length ? "没有匹配的证据" : "尚未保存相关材料"}</h3><p>{source.length ? "调整关键词或筛选条件。" : "已保存的资料会保留来源、时间与原文。"}</p></div> : <div className="evidence-list">{rows.map(item => <button type="button" key={item.material_id} className="evidence-row" onClick={() => openMaterial(item.material_id)}><span className="evidence-number">{item.material_id}</span><div className="evidence-row-body"><div className="evidence-row-meta"><span>{item.author || sourceGroup(item) || "未标注来源主体"}</span><span>{materialType(item)}</span></div><h3>{item.title}</h3><span className="row-meta">发布 {materialDate(item.published_at)} · 读取 {materialDate(item.retrieved_at ?? item.created_at)}</span></div><ArrowUpRight size={16} /></button>)}</div>}
  </div>;
}
