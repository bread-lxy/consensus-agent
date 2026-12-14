import { useState } from "react";
import { ChevronRight } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import type { EvaluationMarks, EvaluationResult, EvaluationRun, EvaluationScore } from "@consensus/web-client";
import { client } from "../api";
import { ErrorNotice, Loading } from "../components";
import { messageOf } from "../model";
import { ItemDialog, labels } from "./Review";

type Detail = EvaluationResult["details"][number];
const pct = (n: number) => (100 * n).toFixed(1).replace(/\.0$/, "") + "%";
const diff = (n: number) => (n > 0 ? "+" : "") + (100 * n).toFixed(1).replace(/\.0$/, "");
const shade = (n: number) => n > 0 ? "ev-positive" : n < 0 ? "ev-negative" : "";
const changes = {
  single: "", repeat: "程序和模型配置相同，差值反映重复运行的波动。", model: "同一研究程序，比较不同模型配置。",
  agent: "研究模型配置相同，比较不同研究程序。", both: "研究程序和模型配置均有变化，无法分别判断各自的影响。",
};
function Metric({ title, score, pairing, intervals }: { title: string; score: EvaluationScore; pairing: boolean; intervals: boolean }) {
  return <article className="ev-score"><h3>{title}</h3>
    <div><strong>{pct(score.b)}</strong>{pairing && <span className={shade(score.delta)}>{diff(score.delta)} 个百分点</span>}</div>
    <meter value={score.b} aria-label={title} min={0} max={1} />
    {pairing ? <><small>基准 {pct(score.a)} · {score.wins} 题提高 / {score.ties} 题持平 / {score.losses} 题下降</small>
      {intervals && <small>差值的 95% 区间为 {score.interval95.map(diff).join(" 至 ")} 个百分点</small>}</> :
      <small>按 {score.n} 道原题分别计算通过率，再取平均值</small>}
  </article>;
}
function Mark({ value, old, title }: { value?: number; old?: number; title: string }) {
  if (value === undefined) return null;
  return <span className={old === undefined ? "" : shade(value - old)}>{title} {old !== undefined ? pct(old) + " → " : ""}{pct(value)}</span>;
}
function changed(row: Detail, direction: 1 | -1) {
  return (["A", "B", "C"] as const).some(k => ((row.b[k] ?? 0) - (row.a[k] ?? 0)) * direction > 0);
}
const kind = (r: Detail) => r.kind === "live" ? "联网" : r.kind === "fixed" ? "交互" : r.kind === "variant"
  ? r.variant === "copy" ? "同源转载" : r.variant === "scope" ? "范围变化" : "新增证据" : "原题";
const needsReview = (m: EvaluationMarks) => m.review || m.errors.length > 0;

export function Results({ subject, baseline, run }: { subject: string; baseline: string; run: EvaluationRun }) {
  const [adjusted, setAdjusted] = useState(false), [item, setItem] = useState(""), [filter, setFilter] = useState("all");
  const query = useQuery({ queryKey: ["evaluation-result", subject, baseline, adjusted], queryFn: () => client.evaluationResult(subject, baseline, adjusted) });
  const data = query.data;
  if (query.isPending) return <Loading label="正在计算逐题结果…" />;
  if (!data) return <ErrorNotice message={messageOf(query.error)} retry={() => void query.refetch()} />;
  const pairing = !!baseline, n = data.A.n, counts = data.b;
  const extra = data.details.filter(r => r.kind === "fixed");
  const variants = data.details.filter(r => r.kind === "variant");
  const filters = [
    { id: "all", name: "全部", match: () => true },
    ...(pairing ? [{ id: "down", name: "有下降", match: (r: Detail) => changed(r, -1) },
      { id: "up", name: "有提高", match: (r: Detail) => changed(r, 1) }] : []),
    { id: "attention", name: "待复核", match: (r: Detail) => !!needsReview(r.b) || (pairing && !!needsReview(r.a)) },
    { id: "edited", name: "已复核", match: (r: Detail) => r.reviewed },
  ];
  const rows = data.details.filter(filters.find(f => f.id === filter)!.match);
  return <section className="ev-results">
    <div className="ev-row"><h2>{pairing ? "版本对比" : "评测结果"}</h2>
      <label className="pi-checkbox"><input type="checkbox" checked={adjusted} onChange={e => setAdjusted(e.target.checked)} />
        计入人工复核（{data.reviews} 项）</label></div>
    {pairing && <p>{changes[data.changes]} 下方差值均为当前结果减去基准。</p>}
    {run.suite === "quick" && <p>快速体验仅包含两道题，适合检查回答和评分过程。样本量不足以判断版本优劣。</p>}
    <div className="ev-metrics">
      <Metric score={data.A} title="基础研究" pairing={pairing} intervals={n >= 24} />
      <Metric score={data.B} title="共识与非共识判断" pairing={pairing} intervals={n >= 24} />
    </div>
    <details className="ev-breakdown"><summary>评分明细与判断偏差</summary>
      <p>引用支持 {counts.supported} / {counts.claims} 条关键事实。缺少依据时声称存在共识 {counts.unsupportedConsensus} / {n-counts.references} 题，遗漏共识 {counts.missedConsensus} / {counts.references} 题。</p>
      <p>非共识判断误报 {counts.falsePositives} / {counts.negatives} 题，遗漏 {counts.missed} / {counts.positive} 题。分母为符合对应条件的题数。</p>
      {extra.length > 0 && <p>交互评审 {extra.length} 项。变式中，符合预期变化 {variants.filter(v => v.b.change).length} / {variants.length} 题，保留原有事实 {variants.filter(v => v.b.stable).length} / {variants.length} 题。交互、变式和联网结果单独列出。</p>}
      {Object.entries(counts.items).sort(([a],[b]) => a.localeCompare(b)).map(([code, count]) => <div key={code} className="ev-row">
        <span>{code} · {labels[code]}</span><span>{pairing && data.a.items[code].passed + " → "}{count.passed} / {count.total} 题通过</span></div>)}
      {pairing && n >= 24 && <p>按共识和不同判断是否成立划分四组，每次在组内抽取成对结果，重复一万次，计算差值的 95% 区间。</p>}
    </details>
    <div className="ev-row"><h2>逐题查看</h2><div className="ev-filters">
      {filters.map(f => <button key={f.id} aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>{f.name} {data.details.filter(f.match).length}</button>)}
    </div></div>
    {rows.map(row => <button key={row.id} className="ev-question" onClick={() => setItem(row.id)}>
      <span className="ev-id">{row.id.split("-")[0].toUpperCase()} · {kind(row)}{row.id.endsWith("report") ? "报告" : ""}</span>
      <span>{row.question}
        {row.reviewed && <small>已复核</small>}
        {needsReview(row.b) && <small className="ev-negative">{row.b.errors.length ? "存在重大错误" : "待复核"}</small>}</span>
      <span className="ev-marks">{(["A", "B", "C"] as const).map(k =>
        <Mark key={k} title={{ A: "基础", B: "判断", C: "交互" }[k]} old={pairing ? row.a[k] : undefined} value={row.b[k]} />)}</span>
      <ChevronRight size={16} /></button>)}
    {!rows.length && <p>没有符合这个条件的题目。</p>}
    {item && <ItemDialog subject={subject} baseline={baseline} item={item} adjusted={adjusted} close={() => setItem("")} />}
  </section>;
}
