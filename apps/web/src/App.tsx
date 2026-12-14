import { lazy, Suspense, useEffect, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BookOpen, Plus, Settings, Archive, History, ChartNoAxesCombined } from "lucide-react";
import { Link, NavLink, Navigate, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { api, client } from "./api";
import { AccountContext } from "./account";
import { AuthPage } from "./AuthPage";
import { ShellLayout, useMedia } from "./layout";
import { ErrorNotice, Loading } from "./components";
import { informationCutoff as cutoffValue, localDateTime, messageOf } from "./model";
import { AccountMenu } from "./AccountMenu";
import { UsageGuide } from "./UsageGuide";
import { ResearchTools } from "./ResearchTools";
import { ModelPicker } from "./ModelPicker";
import { ModelSettings, Preferences } from "./settings";
import { Research } from "./research";
import { ResearchList } from "./ResearchList";
import { LegacyResearch } from "./legacy";
import { useDraft } from "./drafts";

const Evaluations = lazy(() => import("./evaluations/Evaluations").then(module => ({ default: module.Evaluations })));

export function App() {
  const mobile = useMedia("screen and (max-width: 900px)");
  const evaluationLink = <NavLink to="/evaluations"><ChartNoAxesCombined size={17} />研究评测</NavLink>;
  const queries = useQueryClient();
  const location = useLocation();
  const clearAccount = () => {
    void queries.cancelQueries();
    queries.setQueryData(["session"], { authenticated: false, user: null, setupRequired: false, legacyAvailable: false });
    queries.removeQueries({ predicate: query => !["session", "health"].includes(String(query.queryKey[0])) });
  };
  useEffect(() => {
    const expired = () => { clearAccount(); };
    window.addEventListener("consensus:unauthorized", expired);
    return () => window.removeEventListener("consensus:unauthorized", expired);
  }, [queries]);
  const session = useQuery({ queryKey: ["session"], queryFn: api.session });
  const health = useQuery({ queryKey: ["health"], queryFn: api.health, refetchInterval: query => query.state.data?.ready ? 30_000 : 3000 });
  const logout = useMutation({ mutationFn: api.logout, onSuccess: clearAccount });
  if (location.pathname === "/guide" && !session.data?.user) return <main className="pi-main"><Link className="button" to="/">返回登录</Link><UsageGuide /></main>;
  if (session.isPending) return <main className="startup"><h1>Consensus</h1><Loading label="正在连接工作区，服务唤醒可能需要约一分钟…" /></main>;
  if (session.isError) return <main className="startup"><h1>Consensus</h1><ErrorNotice message={messageOf(session.error)} retry={() => void session.refetch()} /></main>;
  if (!session.data?.user) return <AuthPage session={session.data} />;
  const account = session.data.user;
  return <AccountContext value={account}><ShellLayout key={account.id} sidebar={<aside className="pi-sidebar sidebar">
    <Link className="pi-brand" to="/"><span className="brand-mark">c<span>·</span></span>Consensus</Link>
    <Link className="button button-primary" to="/new"><Plus size={17} />新建研究</Link>
    <nav aria-label="工作区导航"><NavLink to="/" end><BookOpen size={17} />研究会话</NavLink>{mobile && evaluationLink}<NavLink to="/archive"><Archive size={17} />已归档</NavLink><NavLink to="/history"><History size={17} />历史研究</NavLink><NavLink to="/models"><Settings size={17} />模型设置</NavLink><NavLink to="/preferences"><Settings size={17} />表达偏好</NavLink><NavLink to="/tools"><Settings size={17} />研究工具</NavLink>{!mobile && evaluationLink}<NavLink to="/guide"><BookOpen size={17} />使用说明</NavLink></nav>
    <div id="sidebar-network" className="sidebar-network" /><div className="pi-account"><span>{account.username}</span><AccountMenu logout={() => logout.mutate()} pending={logout.isPending} /></div>{logout.isError && <ErrorNotice message={messageOf(logout.error)} />}
  </aside>}><main className="pi-main">
    {health.data?.ready !== true ? <div className="pi-wait"><Loading label="服务正在启动或发布交接，保存的研究仍然保留…" />{health.isError && <ErrorNotice message={messageOf(health.error)} retry={() => void health.refetch()} />}</div> : health.data.protocolVersion !== 1 ? <ErrorNotice message="网页与服务版本不一致，请重新加载网页。" /> : <Routes>
      <Route path="/" element={<ResearchList />} /><Route path="/archive" element={<ResearchList archived />} /><Route path="/new" element={<NewResearch />} />
      <Route path="/research/:sessionId" element={<Research />} /><Route path="/history" element={<LegacyResearch />} /><Route path="/history/:taskId" element={<LegacyResearch />} />
      <Route path="/models" element={<ModelSettings />} /><Route path="/preferences" element={<Preferences />} /><Route path="/tools" element={<ResearchTools />} /><Route path="/evaluations/:runId?" element={<Suspense fallback={<Loading label="正在加载评测…" />}><Evaluations /></Suspense>} /><Route path="/guide" element={<UsageGuide />} /><Route path="*" element={<Navigate to="/" replace />} />
    </Routes>}
  </main></ShellLayout></AccountContext>;
}
export function NewResearch() {
  const models = useQuery({ queryKey: ["models"], queryFn: () => client.connections() });
  const location = useLocation();
  const from = typeof location.state?.parentSessionId === "string" ? location.state.parentSessionId as string : "";
  const [draft, setDraft, clearDraft] = useDraft(`new:${from}`, { selection: "auto", mode: "interactive", question: "", title: "", purpose: "",
    scope: typeof location.state?.context === "string" ? location.state.context as string : "", informationCutoff: localDateTime(), language: "", fingerprint: "", requestId: "" });
  const { selection, question, title, purpose, scope, informationCutoff, language } = draft;
  const mode = draft.mode === "autonomous" ? "autonomous" : "interactive";
  const setField = (key: keyof typeof draft, value: string) => setDraft({ ...draft, [key]: value });
  const setSelection = (v: string) => setField("selection", v), setQuestion = (v: string) => setField("question", v), setTitle = (v: string) => setField("title", v);
  const setPurpose = (v: string) => setField("purpose", v), setScope = (v: string) => setField("scope", v), setCutoff = (v: string) => setField("informationCutoff", v), setLanguage = (v: string) => setField("language", v);
  const submission = useRef<{ fingerprint: string; requestId: string } | null>(draft.requestId ? { fingerprint: draft.fingerprint, requestId: draft.requestId } : null);
  const navigate = useNavigate(), queries = useQueryClient();
  const create = useMutation({ mutationFn: async () => {
    const input = { selection: selection === "auto" ? { mode: "auto" as const } : { mode: "explicit" as const, connectionId: selection },
      mode: mode as "interactive" | "autonomous", question: question.trim(), title: title.trim() || undefined, parentSessionId: from || undefined, context: { purpose, scope, informationCutoff: cutoffValue(informationCutoff),
        outputPreference: language ? `本次研究的回答和报告使用${language === "zh" ? "中文" : "English"}。` : undefined } };
    const fingerprint = JSON.stringify(input);
    if (submission.current?.fingerprint !== fingerprint) submission.current = { fingerprint, requestId: crypto.randomUUID() };
    setDraft({ ...draft, ...submission.current });
    return client.startResearch({ ...input, requestId: submission.current.requestId });
  }, onSuccess: session => { clearDraft(); void queries.invalidateQueries({ queryKey: ["sessions"] }); navigate(`/research/${session.sessionId}`); } });
  return <section className="pi-page pi-form-page"><span className="eyebrow">新的研究任务</span><h1>明确研究问题</h1><p className="muted">先了解主题，再确认研究方向；收集证据后一起选择需要继续验证的重点。</p>
    {from && <p className="pi-notice">关联自 <Link to={`/research/${from}`}>原研究</Link>。修改范围后开始，原研究记录继续保留。</p>}
    <form className="form-stack" onSubmit={event => { event.preventDefault(); if (!create.isPending && question.trim()) create.mutate(); }}>
    <label className="field">研究问题<textarea value={question} onChange={event => setQuestion(event.target.value)} maxLength={120000} required rows={5} placeholder="这项研究要回答什么问题" /></label>
    <fieldset className="research-mode"><legend>研究方式</legend><label><input type="radio" name="research-mode" checked={mode === "interactive"} onChange={() => setField("mode", "interactive")} />共同讨论（推荐）<span>在确定方向和选择验证重点时分别等待你的回复。</span></label><label><input type="radio" name="research-mode" checked={mode === "autonomous"} onChange={() => setField("mode", "autonomous")} />自主研究<span>直接开展研究，你可以随时补充要求。</span></label></fieldset>
    <label className="field">研究名称（可选）<input value={title} onChange={event => setTitle(event.target.value)} maxLength={160} placeholder="留空时自动生成标题" /></label>
    <label className="field">研究用途<textarea value={purpose} onChange={event => setPurpose(event.target.value)} maxLength={12000} placeholder="希望据此作出什么判断或决策" /></label><label className="field">研究范围<textarea value={scope} onChange={event => setScope(event.target.value)} maxLength={12000} placeholder="时间、对象、地区与需要排除的范围" /></label>
    <label className="field">信息截止时间（可选）<input type="datetime-local" value={informationCutoff} onChange={event => setCutoff(event.target.value)} /></label>
    <p className="muted">按本机时区填写，用于限定本次研究可使用的信息。</p>
    <label className="field">报告语言<select value={language} onChange={event => setLanguage(event.target.value)}><option value="">跟随表达偏好</option><option value="zh">中文</option><option value="en">English</option></select></label>
    <div className="model-selection-field"><span className="field-label">研究模型</span><ModelPicker value={selection} onChange={setSelection} label="研究模型" disabled={create.isPending} /><p className="field-hint">研究开始后会记录实际使用的服务商与模型。</p></div>
    {models.isError && <ErrorNotice message={messageOf(models.error)} />}{create.isError && <ErrorNotice message={messageOf(create.error)} />}<button className="button button-primary" disabled={create.isPending || !question.trim()}>{create.isPending ? "正在开始研究…" : "开始研究"}</button></form>
  </section>;
}
