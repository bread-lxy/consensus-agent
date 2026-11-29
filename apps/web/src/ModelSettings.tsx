import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CheckCircle2,
  Eye,
  EyeOff,
  LoaderCircle,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { type FormEvent, useState } from "react";
import { toast } from "sonner";
import { api } from "./api";
import { ErrorNotice, Loading, Modal } from "./components";
import { formatDate, messageOf } from "./model";
import type { ModelProviderSummary } from "./modelTypes";

const emptyForm = {
  name: "",
  protocol: "openai_compatible" as "openai_compatible" | "anthropic_messages",
  baseUrl: "https://api.openai.com/v1",
  fullUrl: false,
  modelId: "",
  displayName: "",
  apiKey: "",
};

export function ModelSettings({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const client = useQueryClient();
  const [adding, setAdding] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState(emptyForm);
  const [showKey, setShowKey] = useState(false);
  const [error, setError] = useState("");
  const providers = useQuery({
    queryKey: ["model-providers"],
    queryFn: api.modelProviders,
    enabled: open,
  });
  const invalidate = () => {
    void client.invalidateQueries({ queryKey: ["model-providers"] });
    void client.invalidateQueries({ queryKey: ["models"] });
  };
  const save = useMutation({
    mutationFn: () =>
      editingId
        ? api.updateModelProvider(editingId, {
            name: form.name,
            protocol: form.protocol,
            baseUrl: form.baseUrl,
            fullUrl: form.fullUrl,
            modelId: form.modelId,
            displayName: form.displayName || undefined,
            ...(form.apiKey ? { apiKey: form.apiKey } : {}),
          })
        : api.validateAndSaveModelProvider({
            ...form,
            displayName: form.displayName || undefined,
          }),
    onSuccess: () => {
      invalidate();
      setForm(emptyForm);
      setEditingId(null);
      setAdding(false);
      setError("");
      toast.success(editingId ? "模型配置已更新" : "模型已验证并保存");
    },
    onError: (reason) => setError(messageOf(reason)),
  });
  const update = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      api.updateModelProvider(id, { enabled }),
    onSuccess: invalidate,
    onError: (reason) => toast.error(messageOf(reason)),
  });
  const test = useMutation({
    mutationFn: (id: string) => api.testModelProvider(id),
    onSuccess: ({ test: result }) => {
      invalidate();
      toast.success(result.ok ? "模型连接测试通过" : "模型连接测试未通过");
    },
    onError: (reason) => toast.error(messageOf(reason)),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.deleteModelProvider(id),
    onSuccess: () => {
      invalidate();
      toast.success("模型已删除");
    },
    onError: (reason) => toast.error(messageOf(reason)),
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setError("");
    save.mutate();
  };
  const list = providers.data?.providers ?? [];
  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next && !save.isPending) {
          setAdding(false);
          onOpenChange(false);
        }
      }}
      title={
        adding ? (editingId ? "编辑自定义模型" : "添加自定义模型") : "模型设置"
      }
      description={
        adding
          ? editingId
            ? "修改地址或模型 ID 后会重新验证连接；API Key 留空则保留当前密钥。"
            : "连接测试会验证流式输出、工具调用和研究 Agent 所需能力。"
          : "管理内置模型和自定义 provider。API Key 会由常驻研究服务加密保存，网页不会读取密钥。"
      }
      wide
    >
      {adding ? (
        <form className="form-stack" onSubmit={submit}>
          <label className="field">
            API 格式
            <select
              value={form.protocol}
              onChange={(event) =>
                setForm((current) => ({
                  ...current,
                  protocol: event.target.value as typeof current.protocol,
                  baseUrl:
                    event.target.value === "anthropic_messages"
                      ? "https://api.anthropic.com"
                      : "https://api.openai.com/v1",
                }))
              }
            >
              <option value="openai_compatible">
                OpenAI Chat Completions 兼容
              </option>
              <option value="anthropic_messages">Anthropic Messages</option>
            </select>
          </label>
          <label className="field">
            Provider 名称
            <input
              value={form.name}
              onChange={(event) =>
                setForm({ ...form, name: event.target.value })
              }
              placeholder="例如：DeepSeek"
              required
            />
          </label>
          <label className="field">
            请求地址
            <input
              type="url"
              value={form.baseUrl}
              onChange={(event) =>
                setForm({ ...form, baseUrl: event.target.value })
              }
              placeholder="https://api.openai.com/v1"
              required
            />
            <span className="field-hint">
              OpenAI-compatible 地址填写 API 根路径；Anthropic 填写服务地址。
            </span>
            <span className="checkbox-field">
              <input
                type="checkbox"
                checked={form.fullUrl}
                onChange={(event) =>
                  setForm((current) => ({
                    ...current,
                    fullUrl: event.target.checked,
                  }))
                }
              />
              地址已经包含完整请求路径
            </span>
          </label>
          <div className="form-columns">
            <label className="field">
              模型 ID
              <input
                value={form.modelId}
                onChange={(event) =>
                  setForm({ ...form, modelId: event.target.value })
                }
                placeholder="例如：deepseek-chat"
                required
              />
            </label>
            <label className="field">
              展示名称 <span className="muted optional-label">选填</span>
              <input
                value={form.displayName}
                onChange={(event) =>
                  setForm({ ...form, displayName: event.target.value })
                }
                placeholder="留空使用模型 ID"
              />
            </label>
          </div>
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
          {error && <ErrorNotice message={error} />}
          <footer className="form-actions">
            <button
              type="button"
              className="button button-quiet"
              onClick={() => {
                setAdding(false);
                setError("");
              }}
              disabled={save.isPending}
            >
              返回
            </button>
            <button
              type="submit"
              className="button button-primary"
              disabled={save.isPending}
            >
              {save.isPending && <LoaderCircle size={15} className="spin" />}
              {save.isPending ? "测试连接中…" : "测试并保存"}
            </button>
          </footer>
        </form>
      ) : (
        <div className="model-settings">
          <div className="model-settings-toolbar">
            <p>自定义模型必须通过 Agent 能力测试后才可用于研究。</p>
            <div>
              <button
                type="button"
                className="icon-button"
                aria-label="刷新模型设置"
                onClick={() => void providers.refetch()}
                disabled={providers.isFetching}
              >
                {providers.isFetching ? (
                  <LoaderCircle size={15} className="spin" />
                ) : (
                  <RefreshCw size={15} />
                )}
              </button>
              <button
                type="button"
                className="button button-primary button-small"
                onClick={() => {
                  setEditingId(null);
                  setForm(emptyForm);
                  setAdding(true);
                }}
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
              <p>还没有自定义模型。</p>
              <button
                type="button"
                className="button button-quiet"
                onClick={() => {
                  setEditingId(null);
                  setForm(emptyForm);
                  setAdding(true);
                }}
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
                  busy={update.isPending || remove.isPending || test.isPending}
                  onToggle={(enabled) =>
                    update.mutate({ id: provider.id, enabled })
                  }
                  onEdit={() => {
                    setEditingId(provider.id);
                    setForm({
                      name: provider.name,
                      protocol: provider.protocol,
                      baseUrl: provider.baseUrl,
                      fullUrl: provider.fullUrl,
                      modelId: provider.modelId,
                      displayName: provider.displayName,
                      apiKey: "",
                    });
                    setError("");
                    setAdding(true);
                  }}
                  onTest={() => test.mutate(provider.id)}
                  onDelete={() => remove.mutate(provider.id)}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

function ProviderRow({
  provider,
  busy,
  onToggle,
  onEdit,
  onTest,
  onDelete,
}: {
  provider: ModelProviderSummary;
  busy: boolean;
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
          <span className="model-source-tag">自定义</span>
          {verified ? (
            <CheckCircle2 size={14} />
          ) : (
            <span className="model-warning">待验证</span>
          )}
        </div>
        <p>
          {provider.name} · {provider.modelId}
        </p>
        <div className="model-capability-tags">
          {Object.entries(provider.capabilities)
            .filter(([, enabled]) => enabled)
            .map(([capability]) => (
              <span key={capability}>{capability}</span>
            ))}
          {provider.verifiedAt && (
            <span>验证于 {formatDate(provider.verifiedAt, true)}</span>
          )}
        </div>
        {provider.lastError && (
          <small className="model-settings-error">{provider.lastError}</small>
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
