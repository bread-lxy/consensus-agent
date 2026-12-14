import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ArrowRight, ChevronRight, Check, Clock3, GitCompare, Pause, Play, Square } from "lucide-react";
import { Link, useNavigate, useParams } from "react-router-dom";
import type { EvaluationAction, EvaluationHome, EvaluationRun, EvaluationSuite, PublicConnection } from "@consensus/web-client";
import { client } from "../api";
import { Loading, ErrorNotice } from "../components";
import { messageOf } from "../model";
import { Results } from "./Results";
import "./evaluations.css";

const names = { quick: "快速体验", development: "开发评测", full: "完整评测" };
const states = { queued: "排队中", running: "执行中", paused: "已暂停", completed: "已完成", cancelled: "已取消" };
const active = (r: EvaluationRun) => r.state === "running" || r.state === "queued";
const time = (d: string) => new Date(d).toLocaleString("zh-CN", { hour12: false });
const version = (commit: string) => commit.slice(0, 8);
const modelName = (m: { name: string; modelId: string }) => m.name === m.modelId ? m.name : m.name + " · " + m.modelId;

function subjects(runs: EvaluationRun[]) {
  return runs.filter(r => r.state === "completed").flatMap(r => r.models.map((model, arm) => ({
    id: r.id + "." + arm, model, label: [time(r.created), version(r.commit), modelName(model)].join(" · "), run: r,
  })));
}

export function Evaluations() {
  const { runId } = useParams();
  const heading = useRef<HTMLHeadingElement>(null);
  const home = useQuery({ queryKey: ["evaluations"], queryFn: () => client.evaluations(),
    refetchInterval: q => q.state.data?.runs.some(r => active(r) || r.inFlight) ? 3000 : false, refetchOnMount: "always" });
  const models = useQuery({ queryKey: ["models"], queryFn: () => client.connections() });
  const data = home.data, current = data?.runs.find(r => r.id === runId);
  useEffect(() => { heading.current?.scrollIntoView?.({ block: "nearest" }); }, [runId, !!data]);
  if (home.isPending) return <div className="pi-wait"><Loading label="正在读取评测记录…" /></div>;
  if (!data) return <div className="pi-wait"><ErrorNotice message={messageOf(home.error)} retry={() => void home.refetch()} /></div>;
  const busy = data.runs.find(active);
  return <div className="pi-page ev">
    {runId && <Link className="ev-back" to="/evaluations"><ArrowLeft size={16} />全部评测</Link>}
    <header className="pi-heading"><div><h1 ref={heading}>{current ? names[current.suite] : "研究评测"}</h1>
      <p>{current ? time(current.created) : "用同一组行业问题，检查研究依据、共识判断和反证调查。"}</p></div>
      <span className="ev-version">Agent {version(current?.commit ?? data.commit)}</span></header>
    {home.isError && <ErrorNotice message={messageOf(home.error)} retry={() => void home.refetch()} />}
    {runId ? current ? <Run key={runId} run={current} data={data} /> : <ErrorNotice message="未找到这次评测记录。" /> : <>
      {busy ? <Progress run={busy} link /> : models.isError ? <ErrorNotice message={messageOf(models.error)} retry={() => void models.refetch()} />
        : models.data && <Setup data={data} models={models.data.filter(m => m.enabled && m.verifiedAt && m.keyConfigured)} />}
      <section className="ev-history"><div className="ev-row"><h2>评测记录</h2>
        <button className="text-button" onClick={() => void home.refetch()} disabled={home.isFetching}>刷新记录</button></div>
        {!data.runs.length && <p className="muted">完成评测后，可以在这里查看逐题得分，选择历史版本进行对比。</p>}
        {data.runs.map(r => <Link key={r.id} to={"/evaluations/" + r.id} className="ev-record">
          <div><strong>{names[r.suite]}{r.models.length > 1 ? " · 双模型" : r.baseline ? " · 版本对比" : ""}</strong>
            <p>{time(r.created)} · {version(r.commit)}</p></div>
          <span>{r.models.map(m => m.name).join(" / ")}</span>
          <span className={"ev-state " + r.state}>{states[r.state]}</span><ChevronRight size={16} /></Link>)}
      </section>
    </>}
  </div>;
}

function Setup({ data, models }: { data: EvaluationHome; models: PublicConnection[] }) {
  const [suite, setSuite] = useState<EvaluationSuite>("quick");
  const [mode, setMode] = useState(data.trial.modelId || !models.length ? "trial" : "personal");
  const [model, setModel] = useState(models[0]?.id ?? ""), [other, setOther] = useState(models[1]?.id ?? "");
  const [judge, setJudge] = useState(model), [live, setLive] = useState(false), [baseline, setBaseline] = useState("");
  const trial = mode === "trial" && suite === "quick", two = mode === "pair";
  const online = suite === "full" && live;
  const candidates = subjects(data.runs).filter(s => s.run.suite === suite && s.run.live === online &&
    (trial ? s.run.trial && s.run.judge.modelId === data.trial.modelId : s.run.judge.connectionId === judge));
  const compare = !two && candidates.some(c => c.id === baseline) ? baseline : undefined;
  const budget = data.budgets[online ? "live" : suite] * (two ? 2 : 1);
  const valid = trial ? data.trial.available : models.some(m => m.id === model) && models.some(m => m.id === judge) &&
    (!two || (model !== other && models.some(m => m.id === other)));
  const query = useQueryClient(), navigate = useNavigate();
  const launch = useMutation({ mutationFn: () => client.startEvaluation({
    suite, models: trial ? [] : two ? [model, other] : [model], judge: trial ? undefined : judge, live: online, baseline: compare,
  }), onSuccess: async run => {
    await query.invalidateQueries({ queryKey: ["evaluations"] });
    navigate("/evaluations/" + run.id);
  } });
  const options = (exclude?: string) => models.filter(m => m.id !== exclude).map(m => <option key={m.id} value={m.id}>{modelName(m)}</option>);
  return <form onSubmit={e => { e.preventDefault(); if (valid && !launch.isPending) launch.mutate(); }}>
    <fieldset disabled={launch.isPending}><legend>选择题集</legend>
      <div className="ev-presets">{(["quick", "development", "full"] as const).map(s => {
        const unavailable = s === "full" && !data.full;
        return <button key={s} type="button" aria-pressed={suite === s} disabled={unavailable} onClick={() => {
          setSuite(s); setBaseline("");
        }}><strong>{names[s]}{suite === s && <Check size={18} />}</strong>
          <span>{s === "quick" ? "2 道题" : s === "development" ? "12 道题" : "24 道题 + 6 道变式"}</span>
          <small>{unavailable ? "题集暂不可用" : s === "quick" ? "熟悉评分与复核" : s === "development" ? "检查常见研究问题" : "含 3 次多轮讨论与 1 份报告"}</small></button>;
      })}</div>
      {suite === "full" && <div className="ev-online"><label className="pi-checkbox"><input type="checkbox" checked={online} disabled={!data.search}
        onChange={e => setLive(e.target.checked)} />另加 1 次联网研究与报告</label>
        <small>{data.search ? "使用 " + data.search + " 搜索，单独展示结果，可能消耗搜索额度。" : <Link to="/tools">请先配置研究工具</Link>}</small></div>}
      <div className="ev-options">
        <label>评测方式<select value={mode === "trial" && !trial ? "personal" : mode} onChange={e => { setMode(e.target.value); setBaseline(""); }}>
          {suite === "quick" && <option value="trial">平台免费体验</option>}
          <option value="personal">个人模型</option><option value="pair">双模型对比</option>
        </select></label>
        {trial ? <div className="ev-free"><strong>{data.trial.modelId ?? "平台体验"}</strong><small>{data.trial.message}</small></div> :
          models.length > 0 && <>
            <label>{two ? "研究模型 A" : "研究模型"}<select value={model} onChange={e => { setModel(e.target.value); if (e.target.value === other) setOther(model); }}>{options()}</select></label>
            {two && models.length > 1 && <label>研究模型 B<select value={other} onChange={e => setOther(e.target.value)}>{options(model)}</select></label>}
            <label>评审模型<select value={judge} onChange={e => setJudge(e.target.value)}>{options()}</select></label>
          </>}
        {!two && candidates.length > 0 && <label>历史基准<select value={compare ?? ""} onChange={e => setBaseline(e.target.value)}>
          <option value="">仅评测当前版本</option>{candidates.map(c => <option key={c.id} value={c.id}>{c.label}</option>)}</select></label>}
      </div>
      {!trial && (models.length < (two ? 2 : 1)) && <p className="ev-hint">{two ? "双模型对比需要两个可用连接。" : "请添加可用的个人模型。"} <Link to="/models">前往模型设置</Link></p>}
      {trial && !data.trial.available && <p className="ev-hint">可以选择个人模型，或在共享额度恢复后再试。 <Link to="/models">模型设置</Link></p>}
      {valid && (trial || judge === model || (two && judge === other)) && <p className="ev-hint">研究和评审使用了同一模型，可能偏向自己的回答。建议复核关键题目。</p>}
      <div className="ev-launch"><div><strong>最多 {budget} 次模型请求</strong>
        <small>{trial ? "使用平台免费额度，首次连接验证单独计入共享额度" : "使用所选个人连接，费用按模型供应商规则计算"}{compare ? "。历史基准直接读取已保存的结果" : ""}。</small></div>
        <button type="submit" className="button button-primary" disabled={!valid || launch.isPending}>{launch.isPending ? "正在创建…" : two ? "开始对比" : "开始评测"}<ArrowRight size={17} /></button>
      </div>
    </fieldset>
    {launch.isError && <ErrorNotice message={messageOf(launch.error)} />}
  </form>;
}

function Progress({ run, link = false }: { run: EvaluationRun; link?: boolean }) {
  const query = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const control = useMutation({ mutationFn: (action: EvaluationAction) => client.controlEvaluation(run.id, action),
    onSuccess: () => query.invalidateQueries({ queryKey: ["evaluations"] }) });
  return <section className="ev-progress"><div className="ev-row"><strong>{states[run.state]} · {run.current || names[run.suite]}</strong>
    <span>{run.completed} / {run.steps} 步</span></div>
    <progress max={run.steps} value={run.completed} />
    <p>已记录 {run.requests} / {run.budget} 次请求 · {run.models.map(modelName).join(" / ")}</p>
    {run.reason && <p role="status">{run.reason}</p>}
    {run.state === "paused" && run.requests >= run.budget && <p>请求次数已用完。记录已保存，可以返回新建评测。</p>}
    {run.state === "paused" && run.inFlight && <small>当前请求结束后会保存结果，已发出的请求仍计入额度。</small>}
    {active(run) && <small>网页关闭后会保留进度。云端服务休眠期间，评测可能暂时停止。</small>}
    <div className="pi-actions">{link && <Link to={"/evaluations/" + run.id} className="button">查看进度</Link>}
      {run.state !== "cancelled" && <>{confirm ? <><span>取消后将无法继续这次评测。</span>
        <button className="button" onClick={() => setConfirm(false)}>返回</button>
        <button className="button" disabled={control.isPending} onClick={() => control.mutate("cancel")}>确认取消</button></> : <>
        {run.state === "paused" ? <button className="button" disabled={control.isPending || run.inFlight || run.requests >= run.budget} onClick={() => control.mutate("resume")}><Play size={15} />继续评测</button>
          : <button className="button" disabled={control.isPending} onClick={() => control.mutate("pause")}><Pause size={15} />暂停评测</button>}
        <button className="text-button" onClick={() => setConfirm(true)}><Square size={13} />取消评测</button></>}</>}
    </div>{control.isError && <ErrorNotice message={messageOf(control.error)} />}</section>;
}

function Run({ run, data }: { run: EvaluationRun; data: EvaluationHome }) {
  const ready = run.state === "completed";
  const [arm, setArm] = useState(run.models.length - 1);
  const [baseline, setBaseline] = useState(run.baseline ?? (arm ? run.id + ".0" : ""));
  const ref = run.id + "." + arm;
  const options = subjects(data.runs).filter(s => s.id !== ref && s.run.dataset === run.dataset && s.run.rubric === run.rubric &&
    s.run.judge.fingerprint === run.judge.fingerprint && s.run.search === run.search);
  const base = options.find(s => s.id === baseline);
  return <>
    {!ready && <Progress run={run} />}
    {ready && (options.length > 0 || run.models.length > 1) && <div className="ev-compare">
      <label>查看结果<select value={arm} onChange={e => {
        setArm(Number(e.target.value)); if (run.models.length > 1) setBaseline(ref);
      }}>{run.models.map((m, i) => <option value={i} key={i}>{modelName(m)}</option>)}</select></label>
      <GitCompare size={19} />
      <label>对比基准<select value={base?.id ?? ""} onChange={e => setBaseline(e.target.value)}>
        <option value="">单独查看</option>{options.map(s => <option value={s.id} key={s.id}>{s.label}</option>)}</select></label>
    </div>}
    {base && <p className="ev-hint">基准 · {modelName(base.model)} · {version(base.run.commit)}</p>}
    {ready && !options.length && <p className="ev-hint">使用相同题集和评审模型再次评测，即可对比结果。</p>}
    <details className="ev-meta"><summary><Clock3 size={15} />{!options.length && ready && run.models[0].name + " · "}模型与用量 · {run.requests} / {run.budget} 次请求</summary>
      <p>评审模型 · {modelName(run.judge)} · {version(run.judge.fingerprint)}</p>
      {run.models.map((m,i) => <p key={i}>研究模型 {i ? "B" : "A"} · {modelName(m)} · {version(m.fingerprint)}</p>)}
      <p>程序 {version(run.agent)} · 题集 {version(run.dataset)} · 评分规则 {version(run.rubric)}{run.search && " · 搜索 " + run.search}</p>
      {run.usage.map(u => <p key={u.role}>{u.role === "judge" ? "评审" : "研究 " + u.role} · {u.requests} 次请求 · 输入 {u.input} / 输出 {u.output} / 缓存 {u.cached} 词元 · {u.failures} 次未完成</p>)}
    </details>
    {ready && <Results key={ref + baseline} subject={ref} baseline={base?.id ?? ""} run={run} />}
  </>;
}
