import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, LoaderCircle, RefreshCw } from "lucide-react";
import { useState } from "react";
import { api } from "./api";
import {
  autoModel,
  type ModelOption,
  type ModelSelection,
  modelSelectionLabel,
} from "./modelTypes";

const capabilityLabels: Record<string, string> = {
  toolCalling: "工具",
  streaming: "流式",
  longContext: "长上下文",
  vision: "图像",
  reasoning: "推理",
};

function ModelOptionRow({
  option,
  selected,
  onSelect,
  disabled: parentDisabled,
}: {
  option: ModelOption;
  selected: boolean;
  onSelect: () => void;
  disabled?: boolean;
}) {
  const disabled = parentDisabled || !option.selectable;
  return (
    <button
      type="button"
      className="model-picker-option"
      disabled={disabled}
      onClick={onSelect}
      title={disabled ? "模型尚未通过 Agent 能力验证" : option.modelId}
    >
      <span className="model-picker-option-main">
        <strong>{option.displayName || option.modelId}</strong>
        <small>
          {option.providerName} · {option.modelId}
        </small>
      </span>
      <span className="model-picker-option-meta">
        {option.source === "custom" && <em>自定义</em>}
        {Object.entries(option.capabilities)
          .filter(([, enabled]) => enabled)
          .slice(0, 3)
          .map(([capability]) => (
            <span key={capability}>
              {capabilityLabels[capability] ?? capability}
            </span>
          ))}
        {disabled ? (
          <span className="model-picker-unavailable">不可用</span>
        ) : selected ? (
          <Check size={15} aria-label="已选择" />
        ) : null}
      </span>
    </button>
  );
}

export function ModelPicker({
  value,
  onChange,
  disabled = false,
  compact = false,
  label = "选择模型",
}: {
  value: ModelSelection;
  onChange: (selection: ModelSelection) => void;
  disabled?: boolean;
  compact?: boolean;
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  const client = useQueryClient();
  const models = useQuery({
    queryKey: ["models"],
    queryFn: api.models,
    staleTime: 15_000,
    enabled: open,
  });
  const options = models.data?.models ?? [];
  const builtins = options.filter((item) => item.source === "builtin");
  const custom = options.filter((item) => item.source === "custom");
  const refresh = () => {
    void client.invalidateQueries({ queryKey: ["models"] });
  };
  const select = (selection: ModelSelection) => {
    onChange(selection);
    setOpen(false);
    const details = document.querySelector<HTMLDetailsElement>(
      `[data-model-picker="${label}"]`,
    );
    if (details) details.open = false;
  };
  return (
    <details
      className={`model-picker ${compact ? "model-picker-compact" : ""}`}
      data-model-picker={label}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="model-picker-trigger" aria-label={label}>
        <span>{modelSelectionLabel(value, options)}</span>
        <ChevronDown size={14} />
      </summary>
      <div className="model-picker-popover">
        <div className="model-picker-heading">
          <div>
            <strong>{label}</strong>
            <small>研究任务会记录实际使用的模型</small>
          </div>
          <button
            type="button"
            className="icon-button"
            aria-label="刷新模型列表"
            onClick={refresh}
            disabled={models.isFetching}
          >
            {models.isFetching ? (
              <LoaderCircle size={14} className="spin" />
            ) : (
              <RefreshCw size={14} />
            )}
          </button>
        </div>
        <button
          type="button"
          className="model-picker-auto"
          disabled={disabled}
          onClick={() => select(autoModel)}
        >
          <span>
            <strong>Auto</strong>
            <small>优先使用服务端默认模型，否则使用账户中已验证的模型</small>
          </span>
          {value.mode === "auto" && <Check size={15} />}
        </button>
        {builtins.length > 0 && (
          <ModelPickerGroup title="内置模型">
            {builtins.map((option) => (
              <ModelOptionRow
                key={`${option.providerId}:${option.modelId}`}
                option={option}
                selected={
                  value.mode === "explicit" &&
                  value.providerId === option.providerId &&
                  value.modelId === option.modelId
                }
                disabled={disabled}
                onSelect={() =>
                  !disabled &&
                  select({
                    mode: "explicit",
                    providerId: option.providerId,
                    modelId: option.modelId,
                    source: option.source,
                  })
                }
              />
            ))}
          </ModelPickerGroup>
        )}
        {custom.length > 0 && (
          <ModelPickerGroup title="自定义模型">
            {custom.map((option) => (
              <ModelOptionRow
                key={`${option.providerId}:${option.modelId}`}
                option={option}
                selected={
                  value.mode === "explicit" &&
                  value.providerId === option.providerId &&
                  value.modelId === option.modelId
                }
                disabled={disabled}
                onSelect={() =>
                  !disabled &&
                  select({
                    mode: "explicit",
                    providerId: option.providerId,
                    modelId: option.modelId,
                    source: option.source,
                  })
                }
              />
            ))}
          </ModelPickerGroup>
        )}
        {models.isError && (
          <p className="model-picker-error">模型列表暂时无法读取。</p>
        )}
        {!models.isPending && options.length === 0 && !models.isError && (
          <p className="model-picker-empty">暂无可用模型，请先在模型设置中添加 API Key。</p>
        )}
      </div>
    </details>
  );
}

function ModelPickerGroup({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <section className="model-picker-group">
      <h4>{title}</h4>
      {children}
    </section>
  );
}
