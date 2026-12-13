import type { MaterialDescription, MaterialSearch } from "@consensus/web-client";
import { useQuery } from "@tanstack/react-query";
import { ArrowUpRight, Search } from "lucide-react";
import { useEffect, useState } from "react";
import { client } from "./api";
import { ErrorNotice } from "./components";
import { materialDate, materialLabels, materialType, sourceGroup } from "./material-display";
import { messageOf } from "./model";

const purposes = { sampling: "初始采样", directed: "定向检索", counter_evidence: "反证调查", unmarked: "未标注" };
type Match = MaterialSearch["matches"][number];

/** 完整取得服务端匹配，再组合来源与用途筛选，避免只过滤第一页。 */
async function searchAll(sessionId: string, query: string, signal: AbortSignal) {
  const matches: Match[] = [];
  let offset = 0;
  while (true) {
    const page = await client.materials(sessionId, { query, offset, limit: 100 }, signal);
    matches.push(...page.matches);
    if (page.next_offset === null) return matches;
    if (page.next_offset <= offset) throw new Error("材料分页位置无效，请重试。");
    offset = page.next_offset;
  }
}
function groupOf(material: MaterialDescription) { return material.source_group ? `已标注：${material.source_group}` : sourceGroup(material) ? `域名：${sourceGroup(material)}` : "未标注"; }

/** 原 EvidenceView 的搜索、用途筛选、摘录与行布局，读取 Pi 已保存的正文和标注。 */
export function EvidenceView({ sessionId, materials, openMaterial, kind = "evidence" }: { sessionId: string; materials: MaterialDescription[]; openMaterial: (id: string, line?: number) => void; kind?: "evidence" | "files"; }) {
  const [search, setSearch] = useState(""), [query, setQuery] = useState("");
  const [scope, setScope] = useState("all"), [group, setGroup] = useState("all"), [purpose, setPurpose] = useState("all");
  useEffect(() => { setScope("all"); setGroup("all"); setPurpose("all"); }, [kind]);
  useEffect(() => { const timer = setTimeout(() => setQuery(search.trim()), 150); return () => clearTimeout(timer); }, [search]);
  const revision = materials.map(item => `${item.material_id}:${item.sha256}:${item.purpose ?? ""}:${item.source_group ?? ""}:${item.publisher ?? ""}`).join("|");
  const index = useQuery({ queryKey: ["evidence-index", sessionId, revision], queryFn: ({ signal }) => searchAll(sessionId, "", signal) });
  const matches = useQuery({ queryKey: ["evidence-search", sessionId, revision, query], enabled: Boolean(query), queryFn: ({ signal }) => searchAll(sessionId, query, signal) });
  const indexed = new Map<string, MaterialDescription & Partial<Match>>(materials.map(item => [item.material_id, item]));
  for (const item of index.data ?? []) indexed.set(item.material_id, item);
  const source = [...indexed.values()].filter(item => kind === "files" ? item.kind === "artifact" || item.kind === "calculation" : item.kind === "source" || item.kind === "search");
  const groups = new Set(source.map(groupOf));
  const found = new Map((matches.data ?? []).map(item => [item.material_id, item]));
  const normalized = query.toLocaleLowerCase();
  const rows = source.filter(item => (!query || found.has(item.material_id) || `${item.title} ${item.author ?? ""} ${item.publisher ?? ""} ${item.url ?? ""} ${item.source_group ?? ""} ${item.material_id} ${item.excerpt ?? ""}`.toLocaleLowerCase().includes(normalized))
    && (scope === "all" || item.kind === scope) && (group === "all" || groupOf(item) === group) && (purpose === "all" || (item.purpose ?? "unmarked") === purpose));
  const searching = query !== search.trim() || Boolean(query && matches.isPending), loading = index.isPending || searching;
  return <div className="tab-page"><header className="content-heading"><div><h2>{kind === "files" ? "计算与文件" : "公开证据"}</h2><p>{source.length} 份材料{kind === "evidence" && <> · {groups.size} 个来源分组</>}</p></div></header>
    <div className="list-toolbar"><label className="search-field"><Search size={16} /><span className="sr-only">搜索证据</span><input placeholder="搜索标题、发布者、摘录或保存正文" value={search} onChange={event => setSearch(event.target.value)} /></label>
      <label className="filter-select"><span className="sr-only">材料类型筛选</span><select value={scope} onChange={event => setScope(event.target.value)}><option value="all">全部资料</option>{[...new Set(source.map(item => item.kind))].map(value => <option key={value} value={value}>{materialLabels[value]}</option>)}</select></label>
      {kind === "evidence" && <label className="filter-select"><span className="sr-only">证据用途筛选</span><select value={purpose} onChange={event => setPurpose(event.target.value)}><option value="all">全部用途</option>{Object.entries(purposes).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>}
      {groups.size > 0 && <label className="filter-select"><span className="sr-only">来源分组筛选</span><select value={group} onChange={event => setGroup(event.target.value)}><option value="all">全部来源</option>{[...groups].sort().map(value => <option value={value} key={value}>{value}</option>)}</select></label>}
    </div>
    {loading && <p role="status">正在检索保存正文…</p>}
    {index.isError && <ErrorNotice message={messageOf(index.error)} retry={() => void index.refetch()} />}
    {query && matches.isError && <ErrorNotice message={messageOf(matches.error)} retry={() => void matches.refetch()} />}
    {!loading && <p className="muted">显示 {rows.length} 份匹配材料{kind === "files" && "；计算文件检索标题与已保存摘要，完整数据可打开文件查看。"}</p>}
    {!rows.length && !loading ? <div className="empty-state"><h3>{source.length ? "没有匹配的证据" : "尚未保存相关材料"}</h3><p>{source.length ? "调整关键词或筛选条件。" : "已保存的资料会保留来源、时间与原文。"}</p></div> : <div className="evidence-list">{rows.map(item => {
      const match = found.get(item.material_id), excerpt = match?.excerpt ?? item.excerpt;
      return <button type="button" key={item.material_id} className="evidence-row" onClick={() => openMaterial(item.material_id, match?.line ?? item.line ?? 1)}><span className="evidence-number">{item.material_id}</span><div className="evidence-row-body"><div className="evidence-row-meta"><span>{item.publisher || item.author || sourceGroup(item) || "未标注发布者"}</span><span>{materialType(item)}</span>{kind === "evidence" && <span>{purposes[item.purpose ?? "unmarked"]}</span>}</div><h3>{item.title}</h3>{excerpt && <p>{excerpt}</p>}<span className="row-meta">发布 {materialDate(item.published_at)} · 读取 {materialDate(item.retrieved_at ?? item.created_at)}</span></div><ArrowUpRight size={16} /></button>;
    })}</div>}
  </div>;
}
