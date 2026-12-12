import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ConnectionDraft, ModelPreset, PublicConnection, Preferences as UserPreferences } from "@consensus/web-client";
import { Check, Plus, Settings, X } from "lucide-react";
import { client } from "./api";
import { ErrorNotice, Loading, Modal } from "./components";
import { messageOf } from "./model";

export function ModelSettings() {
  const queries = useQueryClient();
  const connections = useQuery({ queryKey: ["models"], queryFn: () => client.connections() });
  const defaults = useQuery({ queryKey: ["default-model"], queryFn: () => client.defaultConnection() });
  const presets = useQuery({ queryKey: ["presets"], queryFn: () => client.presets() });
  const imports = useQuery({ queryKey: ["model-imports"], queryFn: () => client.modelImports() });
  const [editing, setEditing] = useState<PublicConnection | "new" | null>(null);
  const refresh = () => { void queries.invalidateQueries({ queryKey: ["models"] }); void queries.invalidateQueries({ queryKey: ["default-model"] }); void queries.invalidateQueries({ queryKey: ["model-imports"] }); };
  const action = useMutation({ mutationFn: (task: () => Promise<unknown>) => task(), onSuccess: refresh });
  return <section className="pi-page"><header className="pi-heading"><div><span className="eyebrow">连接与模型</span><h1>模型设置</h1><p>连接通过流式输出与工具调用验证后保存。</p></div><button className="button button-primary" disabled={!presets.data} onClick={() => setEditing("new")}><Plus size={16} />添加连接</button></header>
    {action.isError && <ErrorNotice message={messageOf(action.error)} />}{connections.isPending || presets.isPending ? <Loading /> : connections.isError || presets.isError ? <ErrorNotice message={messageOf(connections.error ?? presets.error)} /> : <div className="pi-list">{connections.data.map(model => <div className="pi-list-item" key={model.id}><div><h2><Settings size={17} /> {model.name}</h2><p>{model.modelId}</p><span className="muted">{model.enabled ? "已启用" : "已停用"} · {model.profile.contextWindow.toLocaleString()} 上下文 Token{defaults.data?.connectionId === model.id && " · 默认连接"}</span></div><div className="pi-actions"><button className="button" onClick={() => setEditing(model)}>编辑</button><button className="button" disabled={!model.enabled || action.isPending || defaults.data?.connectionId === model.id} onClick={() => action.mutate(() => client.setDefaultConnection(model.id))}>设为默认</button><button className="text-button" disabled={action.isPending} onClick={() => { if (window.confirm(`删除连接「${model.name}」？已有研究历史仍可查看，使用此连接的会话将不能继续执行。`)) action.mutate(() => client.deleteConnection(model.id)); }}>删除</button></div></div>)}{!connections.data.length && <div className="pi-empty"><h2>添加你的模型连接</h2><p>选择内置供应商，或填写自定义 API 地址。</p></div>}</div>}
    {defaults.data?.connectionId && <button className="text-button" onClick={() => action.mutate(() => client.setDefaultConnection(null))}>清除默认连接</button>}
    {!!imports.data?.length && <section className="pi-section"><h2>原有模型配置</h2><p className="muted">验证会发送测试请求。原有密钥在服务端转换，无需重新填写。</p>{imports.data.map(item => <div className="pi-list-item" key={item.id}><div><h3>{item.name}</h3><p>{item.issue ?? (item.importedAt ? "已导入" : "等待验证")}</p></div><button className="button" disabled={Boolean(item.issue || item.importedAt) || action.isPending} onClick={() => action.mutate(() => client.importModel(item.id))}>验证并导入</button></div>)}</section>}
    {imports.isError && <ErrorNotice message={messageOf(imports.error)} />}
    {editing && presets.data && <Modal close={() => setEditing(null)}><header className="pi-heading"><h2>{editing === "new" ? "添加模型连接" : "编辑模型连接"}</h2><button aria-label="关闭模型表单" onClick={() => setEditing(null)}><X size={20} /></button></header><ConnectionForm key={editing === "new" ? "new" : editing.id} presets={presets.data} existing={editing === "new" ? undefined : editing} saved={() => { setEditing(null); refresh(); }} /></Modal>}
  </section>;
}
function ConnectionForm({ presets, existing, saved }: { presets: ModelPreset[]; existing?: PublicConnection; saved: () => void }) {
  const previousPreset = presets.find(preset => preset.regions.some(region => region.providerId === existing?.providerId));
  const [source, setSource] = useState<"builtin" | "custom">(existing?.source ?? "builtin");
  const [provider, setProvider] = useState(previousPreset?.id ?? presets[0]?.id ?? ""), [region, setRegion] = useState(previousPreset?.regions.find(r => r.providerId === existing?.providerId)?.id ?? "");
  const preset = presets.find(value => value.id === provider), selectedRegion = preset?.regions.find(value => value.id === region) ?? preset?.regions[0];
  const [name, setName] = useState(existing?.name ?? ""), [model, setModel] = useState(existing?.modelId ?? ""), [api, setApi] = useState<"openai-completions" | "anthropic-messages">(existing?.api === "anthropic-messages" ? "anthropic-messages" : "openai-completions");
  const [base, setBase] = useState(existing?.baseUrl ?? ""), [key, setKey] = useState(""), [full, setFull] = useState(existing?.fullUrl ?? false), [enabled, setEnabled] = useState(existing?.enabled ?? true);
  const [context, setContext] = useState(existing ? String(existing.profile.contextWindow) : ""), [output, setOutput] = useState(existing ? String(existing.profile.maxTokens) : "");
  const [images, setImages] = useState(existing?.profile.input.includes("image") ?? false), [reasoning, setReasoning] = useState(existing?.profile.reasoning ?? false);
  const draft = (): ConnectionDraft => ({ source, name, modelId: model, enabled, apiKey: key.trim() || undefined,
    ...(source === "builtin" ? { providerId: provider, regionId: selectedRegion?.id } : { api, baseUrl: base, fullUrl: full }),
    profile: context || output || images || reasoning ? { contextWindow: context ? Number(context) : undefined, maxTokens: output ? Number(output) : undefined, input: images ? ["text", "image"] : ["text"], reasoning, compat: existing?.profile.compat } : undefined });
  const save = useMutation({ mutationFn: () => existing ? client.updateConnection(existing.id, draft(), existing.updatedAt) : client.createConnection(draft()), onSuccess: saved });
  const test = useMutation({ mutationFn: () => client.testConnection(draft(), existing?.id) });
  const discovery = useMutation({ mutationFn: () => { const { name: _name, modelId: _model, enabled: _enabled, profile: _profile, ...input } = draft(); return client.discover(input, existing?.id); } });
  const busy = save.isPending || test.isPending || discovery.isPending;
  return <form className="form-stack" onSubmit={event => { event.preventDefault(); save.mutate(); }}>
    <label className="field">连接名称<input value={name} onChange={event => setName(event.target.value)} required maxLength={120} /></label>
    <label className="field">连接类型<select value={source} onChange={event => setSource(event.target.value as typeof source)}><option value="builtin">内置供应商</option><option value="custom">自定义 API</option></select></label>
    {source === "builtin" ? <><label className="field">供应商<select value={provider} onChange={event => { setProvider(event.target.value); setRegion(""); setModel(""); }}>{presets.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}</select></label><label className="field">服务地区<select value={selectedRegion?.id ?? ""} onChange={event => { setRegion(event.target.value); setModel(""); }}>{preset?.regions.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}</select></label></> : <><label className="field">协议<select value={api} onChange={event => setApi(event.target.value as typeof api)}><option value="openai-completions">OpenAI Chat Completions</option><option value="anthropic-messages">Anthropic Messages</option></select></label><label className="field">API 地址<input value={base} onChange={event => setBase(event.target.value)} required type="url" placeholder="https://api.example.com/v1" /></label><label className="pi-checkbox"><input type="checkbox" checked={full} onChange={event => setFull(event.target.checked)} />地址为完整请求路径</label></>}
    <label className="field">API Key<input type="password" autoComplete="off" value={key} onChange={event => setKey(event.target.value)} required={!existing} placeholder={existing ? "留空保留原密钥" : "仅保存在服务端"} /></label>
    <label className="field">模型 ID<input list="available-models" value={model} onChange={event => setModel(event.target.value)} required maxLength={300} /><datalist id="available-models">{(discovery.data?.models ?? selectedRegion?.models ?? []).map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</datalist></label>
    <button type="button" className="text-button" disabled={busy} onClick={() => discovery.mutate()}>读取模型目录</button>{discovery.data?.message && <p className="muted">{discovery.data.message}</p>}
    <details><summary>能力与容量</summary><div className="form-stack"><label className="field">上下文 Token 上限<input type="number" min={1} max={100000000} value={context} onChange={event => setContext(event.target.value)} placeholder="使用供应商默认值" /></label><label className="field">输出 Token 上限<input type="number" min={1} max={100000000} value={output} onChange={event => setOutput(event.target.value)} placeholder="使用供应商默认值" /></label><label className="pi-checkbox"><input type="checkbox" checked={images} onChange={event => setImages(event.target.checked)} />支持图像输入</label><label className="pi-checkbox"><input type="checkbox" checked={reasoning} onChange={event => setReasoning(event.target.checked)} />支持思考能力</label></div></details>
    <label className="pi-checkbox"><input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)} />启用连接</label>
    {(save.isError || test.isError || discovery.isError) && <ErrorNotice message={messageOf(save.error ?? test.error ?? discovery.error)} />}{test.isSuccess && <p className="pi-success"><Check size={16} />流式输出与工具调用验证通过</p>}
    <div className="pi-actions"><button className="button" type="button" disabled={busy} onClick={() => test.mutate()}>测试连接</button><button className="button button-primary" disabled={busy}>{save.isPending ? "正在验证并保存…" : "验证并保存"}</button></div>
  </form>;
}
export function Preferences() {
  const value = useQuery({ queryKey: ["preferences"], queryFn: () => client.preferences() });
  return <section className="pi-page pi-form-page"><span className="eyebrow">个人设置</span><h1>表达偏好</h1><p className="muted">偏好随账户保存，在后续研究请求中使用。</p>{value.isPending ? <Loading /> : value.isError ? <ErrorNotice message={messageOf(value.error)} /> : <PreferenceForm value={value.data} />}</section>;
}
function PreferenceForm({ value }: { value: UserPreferences }) {
  const [draft, setDraft] = useState(value), queries = useQueryClient();
  const save = useMutation({ mutationFn: () => client.savePreferences(draft), onSuccess: result => queries.setQueryData(["preferences"], result) });
  return <form className="form-stack" onSubmit={event => { event.preventDefault(); save.mutate(); }}>{([['language', '语言'], ['detail', '详细程度'], ['format', '输出格式']] as const).map(([key, label]) => <label className="field" key={key}>{label}<textarea maxLength={500} value={draft[key] ?? ""} onChange={event => setDraft({ ...draft, [key]: event.target.value })} /></label>)}{save.isError && <ErrorNotice message={messageOf(save.error)} />}{save.isSuccess && <p role="status">已保存</p>}<button className="button button-primary" disabled={save.isPending}>保存偏好</button></form>;
}
