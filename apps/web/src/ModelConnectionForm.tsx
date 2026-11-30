import type { ModelAdapter, ModelProfile } from "@consensus/contracts";
import { useMutation } from "@tanstack/react-query";
import { Eye, EyeOff, LoaderCircle, RefreshCw } from "lucide-react";
import { type FormEvent, useState } from "react";
import { toast } from "sonner";
import { api } from "./api";
import { ErrorNotice, Modal } from "./components";
import { formatDate, messageOf } from "./model";
import {
  clearProfileFields,
  emptyModelForm,
  formFromProvider,
  modelEndpoint,
  type ProfileField,
  profileFromForm,
  profileSourceLabels,
  providerPresets,
} from "./modelConfig";
import type { ModelProviderSummary } from "./modelTypes";

export function ModelConnectionForm({
  provider,
  defaultProviderId,
  onSaved,
  onCancel,
  onClose,
}: {
  provider?: ModelProviderSummary;
  defaultProviderId?: string | null;
  onSaved: () => void;
  onCancel: () => void;
  onClose: () => void;
}) {
  const editingId = provider?.id;
  const [form, setForm] = useState(() =>
    provider ? formFromProvider(provider) : emptyModelForm,
  );
  const [profile, setProfile] = useState<ModelProfile | undefined>(
    provider?.profile,
  );
  const [changedProfileFields, setChangedProfileFields] = useState<
    Set<ProfileField>
  >(new Set());
  const markProfileChange = (field: ProfileField) =>
    setChangedProfileFields((previous) => new Set(previous).add(field));
  const [makeDefault, setMakeDefault] = useState(
    provider ? provider.id === defaultProviderId : defaultProviderId === null,
  );
  const [showKey, setShowKey] = useState(false);
  const [error, setError] = useState("");
  const discover = useMutation({
    mutationFn: () =>
      api.discoverModels({
        protocol: form.protocol,
        adapter: form.adapter,
        baseUrl: form.baseUrl,
        fullUrl: form.fullUrl,
        ...(form.apiKey ? { apiKey: form.apiKey } : {}),
        ...(editingId ? { providerId: editingId } : {}),
      }),
  });
  const save = useMutation({
    mutationFn: async () => {
      const input = {
        name: form.name.trim(),
        protocol: form.protocol,
        adapter: form.adapter,
        baseUrl: form.baseUrl.trim(),
        fullUrl: form.fullUrl,
        modelId: form.modelId.trim(),
        displayName: form.displayName.trim() || undefined,
        profile: profileFromForm(form, profile, changedProfileFields),
      };
      const result = editingId
        ? await api.updateModelProvider(editingId, {
            ...input,
            ...(form.apiKey ? { apiKey: form.apiKey } : {}),
          })
        : await api.validateAndSaveModelProvider({
            ...input,
            apiKey: form.apiKey,
          });
      try {
        if (makeDefault) await api.setDefaultModel(result.provider.id);
        else if (editingId && defaultProviderId === editingId)
          await api.setDefaultModel(null);
      } catch (reason) {
        toast.error(`模型已保存，更新默认模型失败：${messageOf(reason)}`);
      }
      return result;
    },
    onSuccess: () => {
      toast.success(editingId ? "模型配置已更新" : "模型已验证并保存");
      onSaved();
    },
    onError: (reason) => setError(messageOf(reason)),
  });
  const choosePreset = (adapter: ModelAdapter) => {
    const preset = providerPresets.find((item) => item.adapter === adapter);
    if (!preset) return;
    setForm({
      ...emptyModelForm,
      adapter,
      name: preset.name,
      protocol: preset.protocol,
      baseUrl: preset.regions[0]?.url ?? "",
    });
    setProfile(undefined);
    setChangedProfileFields(new Set());
    discover.reset();
  };
  const changeConnection = (
    changes: Partial<Pick<typeof form, "baseUrl" | "fullUrl" | "protocol">>,
  ) => {
    setForm((current) => clearProfileFields({ ...current, ...changes }));
    setProfile(undefined);
    setChangedProfileFields(new Set());
    discover.reset();
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setError("");
    save.mutate();
  };
  const preset = providerPresets.find((item) => item.adapter === form.adapter);
  const busy = save.isPending || discover.isPending;
  return (
    <Modal
      open
      wide
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
      title={editingId ? "编辑模型" : "添加模型"}
      description="填写服务商提供的 API 地址、模型 ID 和密钥。保存时会测试流式输出和完整工具调用。"
    >
      <form className="form-stack model-configuration-form" onSubmit={submit}>
        <fieldset disabled={busy} className="model-form-fields">
          <div className="form-columns">
            <label className="field">
              服务商
              <select
                value={form.adapter}
                onChange={(event) =>
                  choosePreset(event.target.value as ModelAdapter)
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
                <option value="openai_compatible">
                  OpenAI Chat Completions 兼容
                </option>
                <option value="anthropic_messages">
                  Anthropic Messages 兼容
                </option>
              </select>
            </label>
          )}
          {(preset?.regions.length ?? 0) > 1 && (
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
                  }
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
                changeConnection({ baseUrl: event.target.value });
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
                changeConnection({ fullUrl: event.target.checked });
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
              {discover.data.error || discover.data.message}
            </p>
          )}
          <div className="form-columns">
            <label className="field">
              模型 ID
              <input
                value={form.modelId}
                list="discovered-models"
                maxLength={300}
                required
                placeholder="填写服务商提供的模型 ID"
                onChange={(event) => {
                  const model = discover.data?.models.find(
                    (item) => item.id === event.target.value,
                  );
                  setForm(
                    clearProfileFields({
                      ...form,
                      modelId: event.target.value,
                    }),
                  );
                  setProfile(model?.profile);
                  setChangedProfileFields(new Set());
                }}
              />
              <datalist id="discovered-models">
                {discover.data?.models.map((model) => (
                  <option key={model.id} value={model.id}>
                    {model.name ?? model.id}
                  </option>
                ))}
              </datalist>
            </label>
            <label className="field">
              展示名称 <span className="muted optional-label">选填</span>
              <input
                value={form.displayName}
                maxLength={160}
                onChange={(event) =>
                  setForm({ ...form, displayName: event.target.value })
                }
                placeholder="留空使用模型 ID"
              />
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
                    profile?.maxOutputTokens?.toString() ??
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
                  <option value="auto">服务商默认</option>
                  <option value="enabled">开启</option>
                  <option value="disabled">关闭</option>
                </select>
              </label>
            </div>
            <label className="field">
              推理强度 <span className="muted optional-label">选填</span>
              <input
                value={form.reasoningEffort}
                maxLength={40}
                placeholder="服务商支持的值，例如 high"
                onChange={(event) => {
                  setForm({ ...form, reasoningEffort: event.target.value });
                  markProfileChange("reasoningEffort");
                }}
              />
            </label>
          </details>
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
    </Modal>
  );
}

export function ProfileSummary({ profile }: { profile: ModelProfile }) {
  return (
    <div className="model-profile-summary">
      <span>
        能力配置：{profileSourceLabels[profile.source ?? ""] ?? "来源未标注"}
      </span>
      <span>
        上下文 {profile.contextWindow?.toLocaleString() ?? "未知"} · 最大输出{" "}
        {profile.maxOutputTokens?.toLocaleString() ?? "未知"}
      </span>
      {profile.sourceUrl && /^https?:\/\//.test(profile.sourceUrl) && (
        <a href={profile.sourceUrl} target="_blank" rel="noreferrer">
          查看来源
        </a>
      )}
      {profile.observedAt && (
        <span>更新于 {formatDate(profile.observedAt, true)}</span>
      )}
      {profile.notes?.map((note) => (
        <span key={note}>{note}</span>
      ))}
    </div>
  );
}
