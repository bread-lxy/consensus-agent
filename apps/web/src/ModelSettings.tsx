// 页面及 ProviderRow 结构迁移自旧主分支 986f902，账户 API 和额度信息由当前服务提供。
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, LoaderCircle, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useState } from "react";
import type { PublicConnection } from "@consensus/web-client";
import { client } from "./api";
import { ErrorNotice, Loading } from "./components";
import { ModelConnectionForm, ProfileSummary } from "./ModelConnectionForm";
import { draftFromConnection } from "./model-connection";
import { messageOf } from "./model";
import "./ModelSettings.css";
const formatDate = (value: string, _time = true) => new Date(value).toLocaleString();
const capabilityLabels: Record<string, string> = { streaming: "流式输出", tools: "工具调用", images: "图像输入", reasoning: "思考能力" };
type ModelRow = PublicConnection & { displayName: string; status: string; capabilities: Record<string, boolean>; lastError?: string };
export function ModelSettings() {
  const queries = useQueryClient();
  const providers = useQuery({ queryKey: ["models"], queryFn: () => client.connections() });
  const defaults = useQuery({ queryKey: ["default-model"], queryFn: () => client.defaultConnection() });
  const presets = useQuery({ queryKey: ["presets"], queryFn: () => client.presets() });
  const autoQuery = useQuery({ queryKey: ["model-auto"], queryFn: () => client.autoStatus(), refetchInterval: 30_000 });
  const imports = useQuery({ queryKey: ["model-imports"], queryFn: () => client.modelImports() });
  const [adding, setAdding] = useState(false), [editingProvider, setEditingProvider] = useState<PublicConnection>();
  const [notice, setNotice] = useState("");
  const invalidate = () => { for (const key of ["models", "default-model", "model-auto", "model-imports"]) void queries.invalidateQueries({ queryKey: [key] }); };
  const defaultModel = useMutation({ mutationFn: (id: string | null) => client.setDefaultConnection(id), onSuccess: invalidate });
  const update = useMutation({ mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) => { const model = providers.data!.find(item => item.id === id)!; return client.setConnectionEnabled(id, { enabled, expectedUpdatedAt: model.updatedAt }); }, onSuccess: invalidate });
  const test = useMutation({ mutationFn: (id: string) => { setNotice(""); const model = providers.data!.find(item => item.id === id)!; return client.testConnection(draftFromConnection(model, presets.data ?? []), id); }, onSuccess: () => setNotice("模型流式输出与工具调用测试通过") });
  const remove = useMutation({ mutationFn: (id: string) => client.deleteConnection(id), onSuccess: invalidate });
  const importModel = useMutation({ mutationFn: (id: string) => client.importModel(id), onSuccess: invalidate });
  const list: ModelRow[] = (providers.data ?? []).map(model => ({ ...model, displayName: model.profile.displayName || model.modelId, status: model.enabled && model.verifiedAt ? "available" : "disabled", capabilities: { streaming: true, tools: true, images: model.profile.input.includes("image"), reasoning: model.profile.reasoning } }));
  const catalog = { ...autoQuery, isPending: autoQuery.isPending || defaults.isPending, isError: autoQuery.isError || defaults.isError, data: { defaultProviderId: defaults.data?.connectionId, auto: autoQuery.data } };
  const auto = autoQuery.data;
  const startAdding = () => { setEditingProvider(undefined); setAdding(true); };
  const error = defaultModel.error ?? update.error ?? test.error ?? remove.error ?? importModel.error;
  return <section className="pi-page"><header className="pi-heading"><div><span className="eyebrow">连接与模型</span><h1>模型设置</h1><p>添加模型 API，研究任务中可选择所需模型。</p></div></header>
    {error && <ErrorNotice message={messageOf(error)} />}{notice && <p role="status" className="pi-success">{notice}</p>}
      <div className="model-settings">
        <section className="model-auto-summary" aria-label="Auto 模型设置">
          <div className="model-settings-row-title">
            <strong>Auto</strong>
            <span className="model-source-tag">自动选择</span>
          </div>
          <p>优先使用账户默认模型，否则使用平台免费体验。</p>
          <label className="field">
            账户默认模型
            <select
              value={catalog.data?.defaultProviderId ?? ""}
              disabled={
                defaultModel.isPending ||
                providers.isPending ||
                catalog.isPending
              }
              onChange={(event) =>
                defaultModel.mutate(event.target.value || null)
              }
            >
              <option value="">未指定 · 使用平台免费体验</option>
              {list.map((provider) => (
                <option
                  key={provider.id}
                  value={provider.id}
                  disabled={
                    !provider.enabled || provider.status !== "available"
                  }
                >
                  {provider.displayName} · {provider.name}
                  {!provider.enabled
                    ? "（已禁用）"
                    : provider.status !== "available"
                      ? "（待验证）"
                      : ""}
                </option>
              ))}
            </select>
          </label>
          {catalog.isError ? (
            <p className="model-settings-error" role="status">
              无法读取自动选择状态，请刷新。
            </p>
          ) : auto ? (
            <div className="model-auto-status" role="status">
              <strong>
                {auto.available
                  ? `当前使用：${auto.displayName || auto.modelId}`
                  : "Auto 暂不可用"}
              </strong>
              <span>
                {auto.source === "personal"
                  ? "账户 API · 由你的服务商账户计费"
                  : auto.source === "trial"
                    ? "平台免费体验 · 无需个人 API Key"
                    : "尚无可用模型"}
              </span>
              <p>{auto.message}</p>
              {auto.remainingRequests !== undefined && (
                <p>
                  平台共享今日剩余模型请求：{auto.remainingRequests}{" "}
                  次。一次完整研究会包含多次请求。
                </p>
              )}
              {auto.remainingMinuteRequests !== undefined && <p>平台共享本分钟剩余请求：{auto.remainingMinuteRequests} 次。</p>}
              {auto.minuteResetAt && <p>本分钟额度恢复时间：{formatDate(auto.minuteResetAt, true)}</p>}
              {auto.resetAt && (
                <p>额度恢复时间：{formatDate(auto.resetAt, true)}</p>
              )}
              {auto.source === "trial" && (
                <p>
                  经 OpenRouter
                  调用模型，内容会发送至所选服务商。免费体验用于公开信息研究，请勿输入保密资料。研究深度与检查标准保持完整。
                </p>
              )}
            </div>
          ) : (
            <p className="field-hint">
              Auto 状态正在读取，模型选择以服务端结果为准。
            </p>
          )}

        </section>
        <div className="model-settings-toolbar">
          <p>账户模型 · 通过连接测试后可用于研究。</p>
          <div>
            <button
              type="button"
              className="icon-button"
              aria-label="刷新模型设置"
              onClick={invalidate}
              disabled={providers.isFetching || catalog.isFetching}
            >
              {providers.isFetching || catalog.isFetching ? (
                <LoaderCircle size={15} className="spin" />
              ) : (
                <RefreshCw size={15} />
              )}
            </button>
            <button
              type="button"
              className="button button-primary button-small"
              onClick={startAdding}
            >
              <Plus size={15} />
              添加模型
            </button>
          </div>
        </div>
        {providers.isPending ? (
          <Loading label="正在读取模型配置…" />
        ) : providers.isError ? (
          <ErrorNotice
            message={messageOf(providers.error)}
            retry={() => void providers.refetch()}
          />
        ) : list.length === 0 ? (
          <div className="model-settings-empty">
            <p>还没有账户模型。</p>
            <button
              type="button"
              className="button button-quiet"
              onClick={startAdding}
            >
              添加第一个模型
            </button>
          </div>
        ) : (
          <div className="model-settings-list">
            {list.map((provider) => (
              <ProviderRow
                key={provider.id}
                provider={provider}
                isDefault={provider.id === catalog.data?.defaultProviderId}
                busy={
                  update.isPending ||
                  remove.isPending ||
                  test.isPending ||
                  defaultModel.isPending
                }
                onDefault={() => defaultModel.mutate(provider.id)}
                onToggle={(enabled) =>
                  update.mutate({ id: provider.id, enabled })
                }
                onEdit={() => {
                  setEditingProvider(provider);
                  setAdding(true);
                }}
                onTest={() => test.mutate(provider.id)}
                onDelete={() => { if (window.confirm(`删除连接「${provider.name}」？已有研究结果仍可查看，使用此连接的会话将不能继续执行。`)) remove.mutate(provider.id); }}
              />
            ))}
          </div>
        )}
      </div>
    {!!imports.data?.length && <section className="pi-section"><h2>原有模型配置</h2><p className="muted">验证会发送测试请求。原有密钥在服务端转换，无需重新填写。</p>{imports.data.map(item => <div className="pi-list-item" key={item.id}><div><h3>{item.name}</h3><p>{item.issue ?? (item.importedAt ? "已导入" : "等待验证")}</p></div><button className="button" disabled={Boolean(item.issue || item.importedAt) || importModel.isPending} onClick={() => importModel.mutate(item.id)}>验证并导入</button></div>)}</section>}
    {imports.isError && <ErrorNotice message={messageOf(imports.error)} />}{presets.isError && <ErrorNotice message={messageOf(presets.error)} retry={() => void presets.refetch()} />}
    {adding && (presets.data ? <ModelConnectionForm key={editingProvider?.id ?? "new"} presets={presets.data} provider={editingProvider} defaultProviderId={defaults.data?.connectionId} onSaved={() => { invalidate(); setAdding(false); }} onCancel={() => setAdding(false)} /> : <Loading label="正在读取模型预设…" />)}
  </section>;
}
function ProviderRow({
  provider,
  isDefault,
  busy,
  onDefault,
  onToggle,
  onEdit,
  onTest,
  onDelete,
}: {
  provider: ModelRow;
  isDefault: boolean;
  busy: boolean;
  onDefault: () => void;
  onToggle: (enabled: boolean) => void;
  onEdit: () => void;
  onTest: () => void;
  onDelete: () => void;
}) {
  const verified = provider.status === "available";
  return (
    <article className="model-settings-row">
      <div className="model-settings-row-main">
        <div className="model-settings-row-title">
          <strong>{provider.displayName || provider.modelId}</strong>
          <span className="model-source-tag">账户模型</span>
          {isDefault && <span className="model-source-tag">Auto 默认</span>}
          {verified ? (
            <CheckCircle2 size={14} aria-label="连接测试通过" />
          ) : (
            <span className="model-warning">
              {provider.enabled ? "待验证" : "已禁用"}
            </span>
          )}
        </div>
        <p>
          {provider.name} · {provider.modelId}
        </p>
        <div className="model-capability-tags">
          {Object.entries(provider.capabilities)
            .filter(([, enabled]) => enabled)
            .map(([capability]) => (
              <span key={capability}>
                {capabilityLabels[capability] ?? capability}
              </span>
            ))}
          {provider.verifiedAt && (
            <span>验证于 {formatDate(provider.verifiedAt, true)}</span>
          )}
        </div>
        {provider.profile && <ProfileSummary profile={provider.profile} />}
        {provider.lastError && (
          <small className="model-settings-error">{provider.lastError}</small>
        )}
        {!isDefault && verified && provider.enabled && (
          <button
            type="button"
            className="text-button"
            disabled={busy}
            onClick={onDefault}
          >
            设为 Auto 默认
          </button>
        )}
      </div>
      <div className="model-settings-row-actions">
        <button
          type="button"
          className={`toggle ${provider.enabled ? "is-on" : ""}`}
          aria-label={provider.enabled ? "禁用模型" : "启用模型"}
          aria-pressed={provider.enabled}
          disabled={busy}
          onClick={() => onToggle(!provider.enabled)}
        >
          <span />
        </button>
        <button
          type="button"
          className="icon-button"
          aria-label="编辑模型"
          disabled={busy}
          onClick={onEdit}
        >
          <Pencil size={15} />
        </button>
        <button
          type="button"
          className="icon-button"
          aria-label="测试模型连接"
          disabled={busy}
          onClick={onTest}
        >
          <RefreshCw size={15} />
        </button>
        <button
          type="button"
          className="icon-button danger-icon"
          aria-label="删除模型"
          disabled={busy}
          onClick={onDelete}
        >
          <Trash2 size={15} />
        </button>
      </div>
    </article>
  );
}
