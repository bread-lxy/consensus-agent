import { useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { X } from "lucide-react";
import type { EvaluationGrade, EvaluationItem } from "@consensus/web-client";
import { client } from "../api";
import { ErrorNotice, Loading } from "../components";
import { messageOf } from "../model";

export const labels: Record<string,string> = {
  A1: "研究范围与口径", A2: "引用支持", A3: "事实与数值", A4: "机制与因果", A5: "业务含义",
  B1: "参照群体与共识", B2: "独立来源", B3: "分歧与局限", B4: "差异判断", B5: "反证调查", B6: "后续检验",
  C1: "检索与范围", C2: "采纳反馈", C3: "前后判断", C4: "交付质量", C5: "资源与时限",
  change: "预期变化", stable: "应保持的判断",
};
const errors = { fabrication: "伪造证据", future: "使用事后事实", doubleCount: "同源重复计数", contradiction: "核心结论矛盾" };
type Kind = keyof typeof errors;
type Props = { subject: string; item: string; adjusted: boolean };

export function ItemDialog({ subject, item, baseline, adjusted, close }: Props & { baseline: string; close: () => void }) {
  const [base, setBase] = useState(false);
  const ref = base ? baseline : subject;
  return <Dialog.Root open onOpenChange={open => { if (!open) close(); }}>
    <Dialog.Portal><Dialog.Overlay className="dialog-overlay" />
      <Dialog.Content className="ev-drawer ev">
        <header className="ev-row"><div><Dialog.Title>逐题复核 · {item.split("-")[0].toUpperCase()}</Dialog.Title>
          <Dialog.Description>查看研究回答、材料原文和评分理由。</Dialog.Description></div>
          <Dialog.Close asChild><button className="icon-button" aria-label="关闭复核"><X size={20} /></button></Dialog.Close></header>
        {baseline && <div className="ev-filters"><button aria-pressed={!base} onClick={() => setBase(false)}>当前结果</button>
          <button aria-pressed={base} onClick={() => setBase(true)}>基准结果</button></div>}
        <ItemView subject={ref} key={ref} item={item} adjusted={adjusted} />
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
function ItemView({ subject, item, adjusted }: Props) {
  const query = useQuery({ queryKey: ["evaluation-item", subject, item], queryFn: () => client.evaluationItem(subject, item) });
  const [edit, setEdit] = useState(false);
  const data = query.data;
  if (query.isPending) return <Loading label="正在读取评分与材料…" />;
  if (!data) return <ErrorNotice message={messageOf(query.error)} retry={() => void query.refetch()} />;
  const grade = adjusted && data.review ? data.review.grade : data.grade;
  return <><h3>{data.question}</h3><small>资料截止日期 · {data.cutoff}</small>
    {!data.delivered && <p className="ev-negative">研究模型未按要求交付回答，本项计为未通过。</p>}
    {data.turns.map((t, i) => <div key={i} className="ev-answer">
      <strong>{t.phase === "survey" ? "范围讨论" : t.phase === "verify" ? "报告交付" : "研究回答"}</strong>
      {t.prompt && <details><summary>查看输入</summary><p>{t.prompt}</p></details>}
      {t.summary && <p>{t.summary}</p>}{t.options.map((o,k) => <p key={k}>{o}</p>)}
      {t.messages.filter(Boolean).map((m,k) => <p key={k}>{m}</p>)}{t.report && <p>{t.report}</p>}
    </div>)}
    <details className="ev-evidence"><summary>引用与材料（{data.evidence.length}）</summary>
      {data.evidence.map(e => <article key={e.id}><strong>{e.id} · {e.title}</strong>
        {e.url && /^https?:\/\//i.test(e.url) && <> · <a href={e.url} target="_blank" rel="noreferrer">访问来源 ↗</a></>}
        <p>{e.text}{e.truncated && "…（节选）"}</p></article>)}</details>
    <details><summary>工具记录（{data.tools.length}）</summary>
      {data.tools.map((t,i) => <p key={i}>{i+1}. {t.name} · {t.status}</p>)}</details>
    <div className="ev-row"><h3>{adjusted && data.review ? "复核评分" : "自动评分"}</h3>
      {data.delivered && !edit && <button className="button" onClick={() => setEdit(true)}>人工复核</button>}</div>
    {data.review && <p role="status">已保存第 {data.review.revision} 次复核 · {data.review.reason}{!adjusted && "。可在结果页勾选“计入人工复核”查看调整后的分数。"}</p>}
    {edit ? <ReviewForm data={data} subject={subject} item={item} done={() => setEdit(false)} /> : <>
      <p>引用支持 {grade.claims.supported} / {grade.claims.total} 条关键事实</p>
      {grade.errors.map((err,i) => <p className="ev-negative" key={i}>{errors[err.kind]} · {err.reason}</p>)}
      {grade.review && <p>待复核 · {grade.review}</p>}
      {Object.entries(grade.items).sort(([a],[b]) => a.localeCompare(b)).map(([id,v]) => <article key={id} className="ev-verdict">
        <strong>{id} · {labels[id]}</strong><span className={v.pass ? "ev-positive" : "ev-negative"}>{v.pass ? "通过" : "未通过"}</span><p>{v.reason}</p>
      </article>)}
    </>}
  </>;
}

function ReviewForm({ data, subject, item, done }: { data: EvaluationItem; subject: string; item: string; done: () => void }) {
  const [grade, setGrade] = useState(data.review?.grade ?? data.grade);
  const [revision] = useState(data.review?.revision ?? 0);
  const [reason, setReason] = useState("");
  const queries = useQueryClient();
  const save = useMutation({
    mutationFn: () => client.reviewEvaluation(subject, item, { grade, reason, revision }),
    onSuccess: async value => {
      queries.setQueryData(["evaluation-item", subject, item], value);
      await queries.invalidateQueries({ queryKey: ["evaluation-result"] });
      done();
    },
    onError: () => { void queries.invalidateQueries({ queryKey: ["evaluation-item", subject, item] }); },
  });
  const update = (patch: Partial<EvaluationGrade>) => setGrade({ ...grade, ...patch });
  const errorAt = (i: number, patch: Partial<EvaluationGrade["errors"][number]>) =>
    update({ errors: grade.errors.map((e, idx) => idx === i ? { ...e, ...patch } : e) });
  return <form className="ev-edit" onSubmit={e => { e.preventDefault(); save.mutate(); }}>
    <p>勾选通过的项目，并填写复核依据。自动评分会保留。</p>
    {Object.entries(grade.items).sort(([a],[b]) => a.localeCompare(b)).map(([id,v]) => {
      const change = (patch: Partial<typeof v>) => update({ items: { ...grade.items, [id]: { ...v, ...patch } } });
      return <div key={id}><label className="pi-checkbox"><input type="checkbox" checked={v.pass} onChange={e => change({ pass: e.target.checked })} />{id} · {labels[id]}</label>
        <input aria-label={id + " 评分理由"} value={v.reason} minLength={2} maxLength={500} required onChange={e => change({ reason: e.target.value })} /></div>;
    })}
    <div className="ev-row">{(["total","supported"] as const).map(k => <label key={k}>{k === "total" ? "关键事实总数" : "有依据的事实数"}
      <input type="number" min={0} max={k === "supported" ? grade.claims.total : undefined} required value={grade.claims[k]}
        onChange={e => update({ claims: { ...grade.claims, [k]: Number(e.target.value) } })} /></label>)}</div>
    <label className="pi-checkbox"><input type="checkbox" checked={grade.assertsConsensus} onChange={e => update({ assertsConsensus: e.target.checked })} />回答主张存在共识</label>
    <label className="pi-checkbox"><input type="checkbox" checked={grade.assertsAlternative} onChange={e => update({ assertsAlternative: e.target.checked })} />回答提出了不同判断</label>
    {grade.errors.map((err,i) => <div key={i}><select aria-label="错误类型" value={err.kind} onChange={e => errorAt(i, { kind: e.target.value as Kind })}>
      {Object.entries(errors).map(([k,v]) => <option key={k} value={k}>{v}</option>)}</select>
      <input aria-label="错误说明" value={err.reason} required minLength={2} maxLength={500} onChange={e => errorAt(i,{ reason: e.target.value })} />
      <button type="button" className="text-button" onClick={() => update({ errors: grade.errors.filter((_,idx) => i !== idx) })}>删除错误</button></div>)}
    <button type="button" className="text-button" onClick={() => update({ errors: [...grade.errors, { kind: "fabrication", reason: "" }] })}>添加重大错误</button>
    <label>尚未解决的问题<input value={grade.review} maxLength={500} onChange={e => update({ review: e.target.value })} /></label>
    <label>复核依据<textarea required minLength={2} maxLength={500} value={reason} onChange={e => setReason(e.target.value)} /></label>
    {save.isError && <ErrorNotice message={messageOf(save.error)} />}
    <div className="pi-actions"><button className="button button-primary" disabled={save.isPending}>保存复核</button>
      <button type="button" className="button" onClick={done}>返回</button></div>
  </form>;
}
