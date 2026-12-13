// 表单结构迁移自旧主分支 986f902 的 ModelConnectionForm；字段转换使用当前 Pi 模型接口。
import type { ConnectionDraft, ModelPreset, PublicConnection } from "@consensus/web-client";
import { useMutation } from "@tanstack/react-query";
import { Eye, EyeOff, LoaderCircle, RefreshCw, X } from "lucide-react";
import { type FormEvent, useRef, useState } from "react";
import { client } from "./api";
import { ErrorNotice, Modal } from "./components";
import { messageOf } from "./model";
import { profileOverrides } from "./model-connection";
import "./ModelSettings.css";

type Profile = Partial<PublicConnection["profile"]>;
type Form = { adapter: string; name: string; displayName: string; protocol: "openai-completions" | "anthropic-messages"; baseUrl: string; fullUrl: boolean; apiKey: string; modelId: string; contextWindow: string; maxOutputTokens: string; tokenParameter: "auto" | "max_tokens" | "max_completion_tokens"; thinking: "auto" | "enabled" | "disabled"; reasoningEffort: "" | "minimal" | "low" | "medium" | "high" | "xhigh"; images: boolean; reasoning: boolean; enabled: boolean };
const emptyModelForm: Form = { adapter: "generic", name: "", displayName: "", protocol: "openai-completions", baseUrl: "", fullUrl: false, apiKey: "", modelId: "", contextWindow: "", maxOutputTokens: "", tokenParameter: "auto", thinking: "auto", reasoningEffort: "", images: false, reasoning: false, enabled: true };
const clearProfileFields = (form: Form): Form => ({ ...form, contextWindow: "", maxOutputTokens: "", tokenParameter: "auto", thinking: "auto", reasoningEffort: "", images: false, reasoning: false });
export function ModelConnectionForm({ presets, provider, defaultProviderId, onSaved, onCancel }: { presets: ModelPreset[]; provider?: PublicConnection; defaultProviderId?: string | null; onSaved: () => void; onCancel: () => void }) {
  const providerPresets = [...presets.map(item => ({ adapter: item.id, name: item.name, api: item.api, regions: item.regions.map(region => ({ ...region, url: region.baseUrl, label: region.name })) })), { adapter: "generic", name: "自定义 API", api: "openai-completions" as const, regions: [] }];
  const editingId = provider?.id;
  const persisted = useRef(provider), savedFingerprint = useRef<string>(undefined);
  const [form, setForm] = useState<Form>(() => {
    if (!provider) { const preset = providerPresets[0]; return { ...emptyModelForm, adapter: preset.adapter, name: preset.name, baseUrl: preset.regions[0]?.url ?? "", protocol: preset.api === "anthropic-messages" ? preset.api : "openai-completions" }; }
    const preset = provider.source === "builtin" ? presets.find(item => item.regions.some(region => region.providerId === provider.providerId)) : undefined;
    const compat = profileOverrides(provider.profile).compat;
    return { ...emptyModelForm, adapter: preset?.id ?? "generic", name: provider.name, displayName: provider.profile.displayName ?? "", protocol: provider.api === "anthropic-messages" ? provider.api : "openai-completions", baseUrl: provider.baseUrl, fullUrl: provider.fullUrl, modelId: provider.modelId, contextWindow: String(provider.profile.contextWindow), maxOutputTokens: String(provider.profile.maxTokens), tokenParameter: compat?.maxTokensField ?? "auto", thinking: provider.profile.thinkingLevel === "off" ? "disabled" : provider.profile.thinkingLevel ? "enabled" : "auto", reasoningEffort: provider.profile.thinkingLevel === "off" ? "" : provider.profile.thinkingLevel ?? "", images: provider.profile.input.includes("image"), reasoning: provider.profile.reasoning, enabled: provider.enabled };
  });
  const [profile, setProfile] = useState<Profile | undefined>(provider?.profile);
  const [changedProfileFields, setChangedProfileFields] = useState<Set<string>>(new Set());
  const markProfileChange = (field: string) => setChangedProfileFields(previous => new Set(previous).add(field));
  const [makeDefault, setMakeDefault] = useState(provider ? provider.id === defaultProviderId : defaultProviderId === null);
  const [showKey, setShowKey] = useState(false), [error, setError] = useState("");
  const preset = providerPresets.find(item => item.adapter === form.adapter);
  const region = preset?.regions.find(item => item.url.replace(/\/+$/, "") === form.baseUrl.replace(/\/+$/, "")) ?? preset?.regions[0];
  const api = form.adapter === "generic" ? form.protocol : preset?.api;
  const modelEndpoint = (value: Form) => value.fullUrl ? value.baseUrl : value.baseUrl.replace(/\/+$/, "") + (api === "anthropic-messages" ? (/\/v1$/.test(value.baseUrl) ? "/messages" : "/v1/messages") : api === "openai-responses" ? "/responses" : "/chat/completions");
  const draft = (): ConnectionDraft => {
    const previous = provider && form.modelId === provider.modelId && profile === provider.profile ? profileOverrides(provider.profile) : {};
    const compat = { ...(previous.compat ?? {}) };
    if (form.tokenParameter !== "auto") compat.maxTokensField = form.tokenParameter; else delete compat.maxTokensField;
    const input: ConnectionDraft["profile"] = { ...previous,
      displayName: form.displayName.trim() || undefined,
      contextWindow: form.contextWindow ? Number(form.contextWindow) : profile?.contextWindow,
      maxTokens: form.maxOutputTokens ? Number(form.maxOutputTokens) : profile?.maxTokens,
      ...(changedProfileFields.has("images") || (provider && profile === provider.profile) ? { input: form.images ? ["text", "image"] : ["text"] } : profile?.input ? { input: profile.input } : {}),
      ...(changedProfileFields.has("reasoning") || (provider && profile === provider.profile) ? { reasoning: form.reasoning } : profile?.reasoning !== undefined ? { reasoning: profile.reasoning } : {}),
      thinkingLevel: form.thinking === "disabled" ? "off" : form.thinking === "enabled" ? form.reasoningEffort || "medium" : undefined,
      compat: api === "openai-completions" && Object.keys(compat).length ? compat : undefined,
    };
    return { source: form.adapter === "generic" ? "custom" : "builtin", name: form.name.trim(), modelId: form.modelId.trim(), apiKey: form.apiKey.trim() || undefined, enabled: form.enabled, profile: input,
      ...(form.adapter === "generic" ? { api: form.protocol, baseUrl: form.baseUrl.trim(), fullUrl: form.fullUrl } : { providerId: form.adapter, regionId: region?.id }) };
  };
  const discover = useMutation({ mutationFn: () => { const { name: _name, modelId: _model, enabled: _enabled, profile: _profile, ...input } = draft(); return client.discover(input, editingId); } });
  const availableModels = discover.data?.models ?? region?.models ?? [];
  const save = useMutation({ mutationFn: async () => {
    const input = draft(), fingerprint = JSON.stringify(input), previous = persisted.current;
    const result = previous && savedFingerprint.current === fingerprint ? previous : previous
      ? await client.updateConnection(previous.id, input, previous.updatedAt) : await client.createConnection(input);
    persisted.current = result; savedFingerprint.current = fingerprint;
    try {
      if (makeDefault) await client.setDefaultConnection(result.id); else if (provider?.id === defaultProviderId) await client.setDefaultConnection(null);
    } catch (reason) { throw new Error(`模型已保存，更新默认模型失败：${messageOf(reason)}。再次保存会重试默认设置。`); }
    return result;
  }, onSuccess: onSaved, onError: reason => setError(messageOf(reason)) });
  const choosePreset = (adapter: string) => { const next = providerPresets.find(item => item.adapter === adapter)!; setForm({ ...emptyModelForm, adapter, name: next.name, protocol: next.api === "anthropic-messages" ? next.api : "openai-completions", baseUrl: next.regions[0]?.url ?? "" }); setProfile(undefined); setChangedProfileFields(new Set()); discover.reset(); };
  const changeConnection = (changes: Partial<Form>) => { setForm(current => clearProfileFields({ ...current, ...changes })); setProfile(undefined); setChangedProfileFields(new Set()); discover.reset(); };
  const submit = (event: FormEvent) => { event.preventDefault(); setError(""); save.mutate(); };
  const busy = save.isPending || discover.isPending;
  return <Modal close={() => { if (!busy) onCancel(); }}><header className="pi-heading"><div><h2>{editingId ? "编辑模型" : "添加模型"}</h2><p className="muted">填写服务商提供的 API 地址、模型 ID 和密钥。保存时会测试流式输出和完整工具调用。</p></div><button aria-label="关闭模型表单" disabled={busy} onClick={onCancel}><X size={20} /></button></header>
      <form className="form-stack model-configuration-form" onSubmit={submit}>
        <fieldset disabled={busy} className="model-form-fields">
          <div className="form-columns">
            <label className="field">
              服务商
              <select
                value={form.adapter}
                onChange={(event) =>
                  choosePreset(event.target.value as string)
                }
              >
                {providerPresets.map((item) => (
                  <option key={item.adapter} value={item.adapter}>
                    {item.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              连接名称
              <input
                value={form.name}
                onChange={(event) =>
                  setForm({ ...form, name: event.target.value })
                }
                maxLength={120}
                required
              />
            </label>
          </div>
          {form.adapter === "generic" && (
            <label className="field">
              API 格式
              <select
                value={form.protocol}
                onChange={(event) =>
                  changeConnection({
                    protocol: event.target.value as typeof form.protocol,
                  })
                }
              >
                <option value="openai-completions">
                  OpenAI Chat Completions 兼容
                </option>
                <option value="anthropic-messages">
                  Anthropic Messages 兼容
                </option>
              </select>
            </label>
          )}
          {(preset?.regions.length ?? 0) > 0 && (
            <label className="field">
              服务地区
              <select
                value={
                  preset?.regions.some((item) => item.url === form.baseUrl)
                    ? form.baseUrl
                    : "custom"
                }
                onChange={(event) => {
                  if (event.target.value !== "custom") {
                    changeConnection({
                      baseUrl: event.target.value,
                      fullUrl: false,
                    });
                  } else changeConnection({ adapter: "generic" });
                }}
              >
                {preset?.regions.map((region) => (
                  <option key={region.url} value={region.url}>
                    {region.label}
                  </option>
                ))}
                <option value="custom">自定义地址（在下方填写）</option>
              </select>
              <span className="field-hint">
                请选择与 API Key
                所属账户一致的地区，也可以填写代理或专属工作空间地址。
              </span>
            </label>
          )}
          <label className="field">
            请求地址
            <input
              type="url"
              value={form.baseUrl}
              onChange={(event) => {
                changeConnection({ baseUrl: event.target.value, adapter: "generic" });
              }}
              placeholder="https://your-provider.example/v1"
              required
            />
          </label>
          <label className="checkbox-field">
            <input
              type="checkbox"
              checked={form.fullUrl}
              onChange={(event) => {
                changeConnection({ fullUrl: event.target.checked, adapter: event.target.checked ? "generic" : form.adapter });
              }}
            />
            地址已经包含完整请求路径
          </label>
          <p className="model-endpoint-preview">
            实际请求地址：<code>{modelEndpoint(form)}</code>
          </p>
          <label className="field">
            API Key
            <span className="secret-input">
              <input
                type={showKey ? "text" : "password"}
                value={form.apiKey}
                onChange={(event) =>
                  setForm({ ...form, apiKey: event.target.value })
                }
                autoComplete="new-password"
                required={!editingId}
                placeholder={
                  editingId
                    ? "留空保留已保存的密钥"
                    : "填写服务商提供的 API Key"
                }
              />
              <button
                type="button"
                className="icon-button"
                aria-label={showKey ? "隐藏 API Key" : "显示 API Key"}
                onClick={() => setShowKey((value) => !value)}
              >
                {showKey ? <EyeOff size={16} /> : <Eye size={16} />}
              </button>
            </span>
          </label>
          <div className="model-discovery">
            <button
              type="button"
              className="button button-quiet button-small"
              disabled={busy || !form.baseUrl || (!form.apiKey && !editingId)}
              onClick={() => discover.mutate()}
            >
              {discover.isPending ? (
                <LoaderCircle size={15} className="spin" />
              ) : (
                <RefreshCw size={15} />
              )}
              读取可用模型
            </button>
            <span className="field-hint">也可以直接填写模型 ID。</span>
          </div>
          {discover.isError && (
            <p role="status" className="model-settings-error">
              读取模型列表失败：{messageOf(discover.error)}。可以手动填写模型
              ID。
            </p>
          )}
          {discover.data && (
            <p role="status" className="field-hint">
              {discover.data.models.length > 0
                ? `已读取 ${discover.data.models.length} 个模型。输入模型 ID 时可选择。`
                : "服务商没有返回模型列表，请手动填写模型 ID。"}
              {discover.data.message}
            </p>
          )}
          <div className="form-columns">
            <label className="field">
              模型 ID
              <input
                aria-label="模型 ID"
                value={form.modelId}
                list="discovered-models"
                maxLength={300}
                required
                placeholder="填写服务商提供的模型 ID"
                onChange={(event) => {
                  const model = availableModels.find(
                    (item) => item.id === event.target.value,
                  );
                  const nextProfile = model?.profile;
                  setForm({ ...clearProfileFields({ ...form, modelId: event.target.value }),
                    images: Boolean(nextProfile && "input" in nextProfile && nextProfile.input?.includes("image")),
                    reasoning: Boolean(nextProfile && "reasoning" in nextProfile && nextProfile.reasoning),
                  });
                  setProfile(model?.profile);
                  setChangedProfileFields(new Set());
                }}
              />
              <datalist id="discovered-models">
                {availableModels.map((model) => (
                  <option key={model.id} value={model.id}>
                    {model.name ?? model.id}
                  </option>
                ))}
              </datalist>
            </label>
            <label className="field">
              模型展示名称 <span className="muted optional-label">选填</span>
              <input aria-label="模型展示名称（可选）" value={form.displayName} maxLength={160}
                onChange={event => setForm({ ...form, displayName: event.target.value })} placeholder="留空使用模型 ID" />
            </label>
          </div>
          {profile && <ProfileSummary profile={profile} />}
          <details className="model-advanced">
            <summary>高级配置</summary>
            <p className="field-hint">
              留空时使用已读取的能力和服务商默认设置。Token
              是模型计算文本长度的单位；手动设置应以服务商说明为准。
            </p>
            <div className="form-columns">
              <label className="field">
                上下文上限（Token）
                <input
                  type="number"
                  min={1}
                  step={1}
                  value={form.contextWindow}
                  placeholder={
                    profile?.contextWindow?.toString() ?? "自动读取或保持未知"
                  }
                  onChange={(event) => {
                    setForm({ ...form, contextWindow: event.target.value });
                    markProfileChange("contextWindow");
                  }}
                />
              </label>
              <label className="field">
                最大输出（Token）
                <input
                  type="number"
                  min={1}
                  step={1}
                  value={form.maxOutputTokens}
                  placeholder={
                    profile?.maxTokens?.toString() ??
                    "由连接测试与模型配置确定"
                  }
                  onChange={(event) => {
                    setForm({ ...form, maxOutputTokens: event.target.value });
                    markProfileChange("maxOutputTokens");
                  }}
                />
              </label>
              <label className="field">
                输出长度参数
                <select
                  value={form.tokenParameter}
                  disabled={api !== "openai-completions"}
                  onChange={(event) => {
                    setForm({
                      ...form,
                      tokenParameter: event.target
                        .value as typeof form.tokenParameter,
                    });
                    markProfileChange("tokenParameter");
                  }}
                >
                  <option value="auto">自动（按接口配置）</option>
                  <option value="max_tokens">max_tokens</option>
                  <option value="max_completion_tokens">
                    max_completion_tokens
                  </option>
                </select>
              </label>
              <label className="field">
                思考模式
                <select
                  value={form.thinking}
                  onChange={(event) => {
                    setForm({
                      ...form,
                      thinking: event.target.value as typeof form.thinking,
                    });
                    markProfileChange("thinking");
                  }}
                >
                  <option value="auto">默认设置</option>
                  <option value="enabled">开启</option>
                  <option value="disabled">关闭</option>
                </select>
              </label>
            </div>
            <label className="field">
              推理强度 <span className="muted optional-label">选填</span>
              <select value={form.reasoningEffort} onChange={(event) => { setForm({ ...form, thinking: "enabled", reasoningEffort: event.target.value as typeof form.reasoningEffort }); markProfileChange("reasoningEffort"); }}>
                <option value="">自动</option><option value="minimal">最低</option><option value="low">较低</option><option value="medium">中等</option><option value="high">较高</option><option value="xhigh">最高</option>
              </select>
            </label>
            <label className="checkbox-field"><input type="checkbox" checked={form.images} onChange={event => { setForm({ ...form, images: event.target.checked }); markProfileChange("images"); }} />支持图像输入</label>
            <label className="checkbox-field"><input type="checkbox" checked={form.reasoning} onChange={event => { setForm({ ...form, reasoning: event.target.checked }); markProfileChange("reasoning"); }} />模型支持思考能力</label>
          </details>
          <label className="checkbox-field"><input type="checkbox" checked={form.enabled} onChange={event => setForm({ ...form, enabled: event.target.checked })} />启用连接</label>
          <label className="checkbox-field">
            <input
              type="checkbox"
              checked={makeDefault}
              onChange={(event) => setMakeDefault(event.target.checked)}
            />
            设为账户默认模型（供 Auto 使用）
          </label>
        </fieldset>
        {error && <ErrorNotice message={error} />}
        <p className="field-hint">
          连接测试会发起真实模型请求，消耗服务商的少量 Token。
        </p>
        <footer className="form-actions">
          <button
            type="button"
            className="button button-quiet"
            disabled={busy}
            onClick={() => {
              onCancel();
            }}
          >
            返回
          </button>
          <button
            type="submit"
            className="button button-primary"
            disabled={busy}
          >
            {save.isPending && <LoaderCircle size={15} className="spin" />}
            {save.isPending ? "测试连接中…" : "测试并保存"}
          </button>
        </footer>
      </form>
  </Modal>;
}
export function ProfileSummary({ profile }: { profile: Profile }) {
  const sources: Record<string, string> = { catalog: "模型目录", provider: "服务商模型目录", manual: "手动配置" };
  return <div className="model-profile-summary"><span>能力配置：{sources[profile.source ?? ""] ?? "来源未标注"}</span><span>上下文 {profile.contextWindow?.toLocaleString() ?? "未知"} · 最大输出 {profile.maxTokens?.toLocaleString() ?? "未知"}</span>{profile.thinkingLevel && <span>思考设置：{profile.thinkingLevel}</span>}</div>;
}
