import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CheckCircle2,
  LoaderCircle,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { api } from "./api";
import { ErrorNotice, Loading, Modal } from "./components";
import { ModelConnectionForm, ProfileSummary } from "./ModelConnectionForm";
import { formatDate, messageOf } from "./model";
import { capabilityLabels } from "./modelConfig";
import type { ModelProviderSummary } from "./modelTypes";
import "./ModelSettings.css";

export function ModelSettings({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const client = useQueryClient();
  const [adding, setAdding] = useState(false);
  const [editingProvider, setEditingProvider] =
    useState<ModelProviderSummary>();
  const providers = useQuery({
    queryKey: ["model-providers"],
    queryFn: api.modelProviders,
    enabled: open,
  });
  const catalog = useQuery({
    queryKey: ["models"],
    queryFn: api.models,
    enabled: open,
  });
  const invalidate = () => {
    for (const key of ["model-providers", "models", "runtime"])
      void client.invalidateQueries({ queryKey: [key] });
  };
  const defaultModel = useMutation({
    mutationFn: api.setDefaultModel,
    onSuccess: invalidate,
    onError: (reason) => toast.error(messageOf(reason)),
  });
  const update = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      api.updateModelProvider(id, { enabled }),
    onSuccess: invalidate,
    onError: (reason) => toast.error(messageOf(reason)),
  });
  const test = useMutation({
    mutationFn: api.testModelProvider,
    onSuccess: ({ test: result }) => {
      invalidate();
      if (result.ok) toast.success("模型连接测试通过");
      else toast.error("模型连接测试未通过，请查看具体原因。");
    },
    onError: (reason) => toast.error(messageOf(reason)),
  });
  const remove = useMutation({
    mutationFn: api.deleteModelProvider,
    onSuccess: () => {
      invalidate();
      toast.success("模型已删除");
    },
    onError: (reason) => toast.error(messageOf(reason)),
  });

  const startAdding = () => {
    setEditingProvider(undefined);
    setAdding(true);
  };
  const list = providers.data?.providers ?? [];
  const auto = catalog.data?.auto;
  if (adding && open)
    return (
      <ModelConnectionForm
        provider={editingProvider}
        defaultProviderId={catalog.data?.defaultProviderId}
        onSaved={() => {
          invalidate();
          setAdding(false);
        }}
        onCancel={() => setAdding(false)}
        onClose={() => {
          setAdding(false);
          onOpenChange(false);
        }}
      />
    );
  return (
    <Modal
      open={open}
      wide
      onOpenChange={onOpenChange}
      title="模型设置"
      description="API Key 由研究服务加密保存。Auto 优先使用账户默认模型，否则使用平台免费体验。"
    >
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
                {auto.source === "custom"
                  ? "账户 API · 由你的服务商账户计费"
                  : auto.source === "trial"
                    ? "平台免费体验 · 无需个人 API Key"
                    : "尚无可用模型"}
              </span>
              <p>{auto.message}</p>
              {auto.remainingRequests !== undefined && (
                <p>
                  平台今日剩余模型请求：{auto.remainingRequests}{" "}
                  次。一次完整研究会包含多次请求。
                </p>
              )}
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
          <a
            className="text-button"
            href={`${import.meta.env.BASE_URL}report-demo/`}
            target="_blank"
            rel="noreferrer"
          >
            查看真实研究示例
          </a>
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
                onDelete={() => remove.mutate(provider.id)}
              />
            ))}
          </div>
        )}
      </div>
    </Modal>
  );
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
  provider: ModelProviderSummary;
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
