import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CheckCircle2,
  Copy,
  LoaderCircle,
  Monitor,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { api, type CodexConnectorPairing } from "./api";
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
      description="连接当前电脑的 Codex，或添加模型 API。研究任务中可选择所需模型。"
    >
      <div className="model-settings">
        <CodexConnectorSettings active={open} />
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

function CodexConnectorSettings({ active }: { active: boolean }) {
  const client = useQueryClient();
  const [pairing, setPairing] = useState<CodexConnectorPairing>();
  const [expired, setExpired] = useState(false);
  const [revokeId, setRevokeId] = useState<string>();
  const connectors = useQuery({
    queryKey: ["codex-connectors"],
    queryFn: api.codexConnectors,
    enabled: active,
    refetchInterval: active ? 5_000 : false,
  });
  const list = connectors.data?.connectors ?? [];
  const stateKey = list
    .map(
      ({ id, online, authenticated, models }) =>
        `${id}:${online}:${authenticated}:${models.map((model) => model.id).join(",")}`,
    )
    .join(";");
  const lastState = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!active || lastState.current === stateKey) return;
    lastState.current = stateKey;
    // The normal model picker consumes this same account's live connector models.
    void client.invalidateQueries({ queryKey: ["models"] });
    void client.invalidateQueries({ queryKey: ["runtime"] });
  }, [active, client, stateKey]);
  useEffect(() => {
    if (!pairing) return;
    setExpired(false);
    const timer = window.setTimeout(
      () => setExpired(true),
      Math.max(0, Date.parse(pairing.expiresAt) - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [pairing]);
  const createPairing = useMutation({
    mutationFn: api.createCodexPairing,
    onSuccess: setPairing,
    onError: (reason) => toast.error(messageOf(reason)),
  });
  const revoke = useMutation({
    mutationFn: api.revokeCodexConnector,
    onSuccess: () => {
      setRevokeId(undefined);
      for (const key of ["codex-connectors", "models", "runtime"])
        void client.invalidateQueries({ queryKey: [key] });
      toast.success("已撤销电脑连接");
    },
    onError: (reason) => toast.error(messageOf(reason)),
  });
  const copyCode = async () => {
    if (!pairing || expired) return;
    try {
      await navigator.clipboard.writeText(pairing.code);
      toast.success("连接码已复制");
    } catch {
      toast.error("无法自动复制，请选中连接码手动复制。");
    }
  };
  return (
    <section
      className="codex-connector-settings"
      aria-labelledby="codex-connector-title"
    >
      <div className="codex-connector-heading">
        <div>
          <h3 id="codex-connector-title">
            <Monitor size={18} aria-hidden="true" />
            当前电脑 · Codex CLI
          </h3>
          <p>
            使用本机 Codex 已登录的 ChatGPT
            账号执行研究，报告和核查结果保存到网页中的原任务。
          </p>
        </div>
        <button
          type="button"
          className="button button-small"
          onClick={() => createPairing.mutate()}
          disabled={createPairing.isPending}
        >
          {createPairing.isPending && (
            <LoaderCircle size={15} className="spin" />
          )}
          {pairing ? "重新生成连接码" : "生成连接码"}
        </button>
      </div>
      <p className="codex-connector-note">
        执行期间，电脑和研究连接程序需要保持在线。ChatGPT 登录凭证留在本机。
      </p>
      {pairing && (
        <fieldset className="codex-pairing" aria-label="电脑连接码">
          <div className="field">
            <label htmlFor="codex-pairing-code">一次性连接码</label>
            <div className="codex-pairing-code">
              <input
                id="codex-pairing-code"
                type="text"
                readOnly
                value={pairing.code}
                spellCheck={false}
                autoComplete="off"
                onFocus={(event) => event.currentTarget.select()}
              />
              <button
                type="button"
                className="button button-small"
                onClick={() => void copyCode()}
                disabled={expired}
                aria-label="复制连接码"
              >
                <Copy size={15} />
                复制
              </button>
            </div>
          </div>
          <p role="status">
            {expired
              ? "连接码已过期，请重新生成。"
              : `有效期至 ${formatDate(pairing.expiresAt, true)}`}
          </p>
          {!expired && (
            <p>
              在这台电脑的研究连接程序中输入连接码。连接成功后，在研究对话的模型菜单中选择
              Codex CLI 下的模型。
            </p>
          )}
        </fieldset>
      )}
      {connectors.isPending ? (
        <p className="codex-connector-note" role="status">
          <LoaderCircle size={14} className="spin" />
          正在检查电脑连接…
        </p>
      ) : connectors.isError ? (
        <ErrorNotice
          message={messageOf(connectors.error)}
          retry={() => void connectors.refetch()}
        />
      ) : list.length === 0 ? (
        <p className="codex-connector-empty">
          尚未连接电脑。生成连接码后，可关联这台电脑的 Codex 账号。
        </p>
      ) : (
        <ul className="codex-connector-list">
          {list.map((connector) => {
            const ready = connector.online && connector.authenticated;
            return (
              <li key={connector.id}>
                <div className="codex-connector-row">
                  <div className="codex-connector-identity">
                    <strong>{connector.name}</strong>
                    <span
                      className={`codex-connector-status${ready ? " is-ready" : ""}`}
                    >
                      {ready && <CheckCircle2 size={14} aria-hidden="true" />}
                      {ready
                        ? "已连接"
                        : connector.online
                          ? "Codex 未就绪"
                          : "离线"}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="text-button"
                    onClick={() => setRevokeId(connector.id)}
                    disabled={revoke.isPending}
                    aria-label={`撤销 ${connector.name} 的连接`}
                  >
                    撤销连接
                  </button>
                </div>
                {connector.statusMessage && <p>{connector.statusMessage}</p>}
                {ready && connector.models.length > 0 && (
                  <ul
                    className="codex-connector-models"
                    aria-label={`${connector.name} 可用模型`}
                  >
                    {connector.models.map((model) => (
                      <li key={model.id}>{model.displayName || model.id}</li>
                    ))}
                  </ul>
                )}
                {!connector.online && connector.lastSeenAt && (
                  <p>最近连接：{formatDate(connector.lastSeenAt, true)}</p>
                )}
                {revokeId === connector.id && (
                  <fieldset
                    className="codex-connector-confirm"
                    aria-label={`确认撤销 ${connector.name}`}
                  >
                    <p>
                      撤销与“{connector.name}
                      ”的连接？该电脑将不能继续执行你的研究任务。
                    </p>
                    <div>
                      <button
                        type="button"
                        className="button button-small"
                        onClick={() => setRevokeId(undefined)}
                        disabled={revoke.isPending}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        className="button button-small"
                        onClick={() => revoke.mutate(connector.id)}
                        disabled={revoke.isPending}
                      >
                        {revoke.isPending ? "正在撤销…" : "确认撤销"}
                      </button>
                    </div>
                  </fieldset>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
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
