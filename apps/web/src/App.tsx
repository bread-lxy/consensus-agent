import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BookOpen, Plus, Settings, LogOut, Archive, History, ArrowUpRight } from "lucide-react";
import { Link, NavLink, Navigate, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { api, client } from "./api";
import { AccountContext } from "./account";
import { AuthPage } from "./AuthPage";
import { ShellLayout } from "./layout";
import { ErrorNotice, Loading } from "./components";
import { informationCutoff as cutoffValue, localDateTime, messageOf, statusLabels } from "./model";
import { ModelSettings, Preferences } from "./settings";
import { Research } from "./research";
import { LegacyResearch } from "./legacy";
import { useDraft } from "./drafts";

export function App() {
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
  if (location.pathname === "/guide" && !session.data?.user) return <main className="pi-main"><Link className="button" to="/">返回登录</Link><Guide /></main>;
  if (session.isPending) return <main className="startup"><h1>Consensus</h1><Loading label="正在连接工作区，服务唤醒可能需要约一分钟…" /></main>;
  if (session.isError) return <main className="startup"><h1>Consensus</h1><ErrorNotice message={messageOf(session.error)} retry={() => void session.refetch()} /></main>;
  if (!session.data?.user) return <AuthPage session={session.data} />;
  const account = session.data.user;
  return <AccountContext value={account}><ShellLayout key={account.id} sidebar={<aside className="pi-sidebar sidebar">
    <Link className="pi-brand" to="/"><span className="brand-mark">c<span>·</span></span>Consensus</Link>
    <Link className="button button-primary" to="/new"><Plus size={17} />新建研究</Link>
    <nav aria-label="工作区导航"><NavLink to="/" end><BookOpen size={17} />研究会话</NavLink><NavLink to="/archive"><Archive size={17} />已归档</NavLink><NavLink to="/history"><History size={17} />历史研究</NavLink><NavLink to="/models"><Settings size={17} />模型设置</NavLink><NavLink to="/preferences"><Settings size={17} />表达偏好</NavLink><NavLink to="/guide"><BookOpen size={17} />使用说明</NavLink></nav>
    <div id="sidebar-network" className="sidebar-network" /><div className="pi-account"><span>{account.username}</span><button aria-label="退出登录" title="退出登录" onClick={() => logout.mutate()} disabled={logout.isPending}><LogOut size={17} /></button></div>{logout.isError && <ErrorNotice message={messageOf(logout.error)} />}
  </aside>}><main className="pi-main">
    {health.data?.ready !== true ? <div className="pi-wait"><Loading label="服务正在启动或发布交接，保存的研究仍然保留…" />{health.isError && <ErrorNotice message={messageOf(health.error)} retry={() => void health.refetch()} />}</div> : health.data.protocolVersion !== 1 ? <ErrorNotice message="网页与服务版本不一致，请重新加载网页。" /> : <Routes>
      <Route path="/" element={<ResearchList />} /><Route path="/archive" element={<ResearchList archived />} /><Route path="/new" element={<NewResearch />} />
      <Route path="/research/:sessionId" element={<Research />} /><Route path="/history" element={<LegacyResearch />} /><Route path="/history/:taskId" element={<LegacyResearch />} />
      <Route path="/models" element={<ModelSettings />} /><Route path="/preferences" element={<Preferences />} /><Route path="/guide" element={<Guide />} /><Route path="*" element={<Navigate to="/" replace />} />
    </Routes>}
  </main></ShellLayout></AccountContext>;
}
function ResearchList({ archived = false }: { archived?: boolean }) {
  const [offset, setOffset] = useState(0);
  const rows = useQuery({ queryKey: ["sessions", archived, offset], queryFn: () => client.sessions(archived, offset),
    refetchInterval: query => query.state.data?.items.some(item => item.titleStatus === "pending" || item.status === "running") ? 3000 : false });
  return <section className="pi-page"><header className="pi-heading"><div><span className="eyebrow">研究工作台</span><h1>{archived ? "已归档研究" : "研究会话"}</h1><p>从公开证据出发，检查共识、分歧与验证方向。</p></div><Link className="button" to="/new"><Plus size={16} />新建研究</Link></header>
    {rows.isPending ? <Loading /> : rows.isError ? <ErrorNotice message={messageOf(rows.error)} retry={() => void rows.refetch()} /> : <>{rows.data.items.length ? <div className="pi-list">{rows.data.items.map(row => <Link className="pi-list-item" to={`/research/${row.sessionId}`} key={row.sessionId}><div><h2>{row.title}</h2><span className="muted">{statusLabels[row.status ?? ""] ?? "尚未开始"} · {new Date(row.updatedAt).toLocaleString()}</span></div><ArrowUpRight size={18} /></Link>)}</div> : <div className="pi-empty"><BookOpen size={32} /><h2>{archived ? "没有已归档的研究" : "开始一项研究"}</h2><p>写下问题、范围和决策用途，研究过程中可以检查证据与计算结果。</p></div>}
    <div className="pi-actions"><button disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 30))}>上一页</button><button disabled={rows.data.nextOffset === null} onClick={() => setOffset(rows.data.nextOffset!)}>下一页</button></div></>}
  </section>;
}
export function NewResearch() {
  const models = useQuery({ queryKey: ["models"], queryFn: () => client.connections() });
  const location = useLocation();
  const from = typeof location.state?.parentSessionId === "string" ? location.state.parentSessionId as string : "";
  const [draft, setDraft, clearDraft] = useDraft(`new:${from}`, { selection: "auto", question: "", title: "", purpose: "",
    scope: typeof location.state?.context === "string" ? location.state.context as string : "", informationCutoff: localDateTime(), language: "", fingerprint: "", requestId: "" });
  const { selection, question, title, purpose, scope, informationCutoff, language } = draft;
  const setField = (key: keyof typeof draft, value: string) => setDraft({ ...draft, [key]: value });
  const setSelection = (v: string) => setField("selection", v), setQuestion = (v: string) => setField("question", v), setTitle = (v: string) => setField("title", v);
  const setPurpose = (v: string) => setField("purpose", v), setScope = (v: string) => setField("scope", v), setCutoff = (v: string) => setField("informationCutoff", v), setLanguage = (v: string) => setField("language", v);
  const submission = useRef<{ fingerprint: string; requestId: string } | null>(draft.requestId ? { fingerprint: draft.fingerprint, requestId: draft.requestId } : null);
  const navigate = useNavigate(), queries = useQueryClient();
  const create = useMutation({ mutationFn: async () => {
    const input = { selection: selection === "auto" ? { mode: "auto" as const } : { mode: "explicit" as const, connectionId: selection },
      question: question.trim(), title: title.trim() || undefined, parentSessionId: from || undefined, context: { purpose, scope, informationCutoff: cutoffValue(informationCutoff),
        outputPreference: language ? `本次研究的回答和报告使用${language === "zh" ? "中文" : "English"}。` : undefined } };
    const fingerprint = JSON.stringify(input);
    if (submission.current?.fingerprint !== fingerprint) submission.current = { fingerprint, requestId: crypto.randomUUID() };
    setDraft({ ...draft, ...submission.current });
    return client.startResearch({ ...input, requestId: submission.current.requestId });
  }, onSuccess: session => { clearDraft(); void queries.invalidateQueries({ queryKey: ["sessions"] }); navigate(`/research/${session.sessionId}`); } });
  return <section className="pi-page pi-form-page"><span className="eyebrow">新的研究任务</span><h1>明确研究问题</h1><p className="muted">写下问题后即可开始研究。研究过程中可以查看进度、补充要求与检查材料。</p>
    {from && <p className="pi-notice">关联自 <Link to={`/research/${from}`}>原研究</Link>。修改范围后开始，原研究记录继续保留。</p>}
    <form className="form-stack" onSubmit={event => { event.preventDefault(); if (!create.isPending && question.trim()) create.mutate(); }}>
    <label className="field">研究问题<textarea value={question} onChange={event => setQuestion(event.target.value)} maxLength={120000} required rows={5} placeholder="这项研究要回答什么问题" /></label>
    <label className="field">研究名称（可选）<input value={title} onChange={event => setTitle(event.target.value)} maxLength={160} placeholder="留空时自动生成标题" /></label>
    <label className="field">研究用途<textarea value={purpose} onChange={event => setPurpose(event.target.value)} maxLength={12000} placeholder="希望据此作出什么判断或决策" /></label><label className="field">研究范围<textarea value={scope} onChange={event => setScope(event.target.value)} maxLength={12000} placeholder="时间、对象、地区与需要排除的范围" /></label>
    <label className="field">信息截止时间（可选）<input type="datetime-local" value={informationCutoff} onChange={event => setCutoff(event.target.value)} /></label>
    <p className="muted">按本机时区填写，用于限定本次研究可使用的信息。</p>
    <label className="field">报告语言<select value={language} onChange={event => setLanguage(event.target.value)}><option value="">跟随表达偏好</option><option value="zh">中文</option><option value="en">English</option></select></label>
    <label className="field">模型<select value={selection} onChange={event => setSelection(event.target.value)}><option value="auto">自动选择：默认连接或平台体验模型</option>{models.data?.filter(model => model.enabled).map(model => <option value={model.id} key={model.id}>{model.name} · {model.modelId}</option>)}</select></label>
    {models.isError && <ErrorNotice message={messageOf(models.error)} />}{create.isError && <ErrorNotice message={messageOf(create.error)} />}<button className="button button-primary" disabled={create.isPending || !question.trim()}>{create.isPending ? "正在开始研究…" : "开始研究"}</button></form>
  </section>;
}
function Guide() { return <article className="pi-page pi-form-page"><span className="eyebrow">使用说明</span><h1>研究与证据</h1><p>在模型设置中配置并验证模型连接，填写研究问题、范围和用途后点击开始研究。名称留空时自动生成标题，也可以手动命名。信息截止时间可以单独设置。未发送的草稿保存在当前浏览器，按账户和研究分别保存。</p><h2>过程与审批</h2><p>回答和工具进度会持续显示。需要授权或增加预算时，页面显示审批请求，由你选择批准或拒绝。停止按钮会取消当前运行并保存已有材料。</p><h2>补充要求与追问</h2><p>研究过程中也可以发送消息：选择“尽快处理”，在当前工具完成后处理；选择“当前研究结束后”，完成当前研究后继续处理。尚未投递的消息可以撤回或提前处理。停止后未确认投递的消息会保留原文，请检查对话后决定是否重新发送。输入框支持 Ctrl / Command + Enter 发送。</p><h2>结果与材料</h2><p>点击“结果”查看完整回答及保存的笔记，通过“结果与版本”切换。点击正文引用可以查看对应材料和行号，也可以下载完整正文及计算文件。选中结果正文后，可以引用原文要求解释、核查或修改；“新建关联研究”带入当前结果摘要，供你修改研究范围。</p><h2>导出与布局</h2><p>结果支持下载 Markdown、完整记录 JSON 和证据 CSV；点击“打印 / PDF”，在浏览器打印窗口选择保存为 PDF。电脑页面可以拖动分隔线调整导航和阅读区域宽度，双击恢复默认。手机页面点击“结果”或“材料”打开阅读区域。</p><h2>恢复与历史</h2><p>关闭网页后研究继续执行，重新打开会话可以查看已保存内容。服务重启后，点击恢复研究继续处理。归档保留原有研究，可以恢复归档。原有研究可在“历史研究”中查看报告、证据、共识、假设、评分、交付版本和图表，并按记录类型筛选或导出。</p></article>; }
