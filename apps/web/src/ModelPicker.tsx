import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, LoaderCircle, RefreshCw } from "lucide-react";
import { useState } from "react";
import { api } from "./api";
import { DropdownMenu as Dropdown } from "./components/ui/dropdown-menu";
import {
  autoModel,
  type ModelOption,
  type ModelSelection,
  modelKey,
  modelSelectionLabel,
} from "./modelTypes";
import "./ModelPicker.css";

const capabilityLabels: Record<string, string> = {
  toolCalling: "工具",
  streaming: "流式",
  longContext: "长上下文",
  vision: "图像",
  reasoning: "推理",
};

function optionSelection(option: ModelOption): ModelSelection {
  return {
    mode: "explicit",
    providerId: option.providerId,
    modelId: option.modelId,
    source: option.source,
  };
}

function ModelOptionRow({ option }: { option: ModelOption }) {
  return (
    <Dropdown.RadioItem
      className="model-picker-option"
      value={modelKey(optionSelection(option))}
      disabled={!option.selectable}
      title={option.selectable ? option.modelId : "模型尚未通过 Agent 能力验证"}
    >
      <span className="model-picker-option-main">
        <strong>{option.displayName || option.modelId}</strong>
        <small>
          {option.providerName} · {option.modelId}
        </small>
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
          {!option.selectable && (
            <span className="model-picker-unavailable">不可用</span>
          )}
        </span>
      </span>
      <Dropdown.ItemIndicator className="model-picker-check">
        <Check size={16} aria-hidden="true" />
      </Dropdown.ItemIndicator>
    </Dropdown.RadioItem>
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
  const select = (key: string) => {
    if (key === "auto") {
      onChange(autoModel);
    } else {
      const option = options.find(
        (item) => modelKey(optionSelection(item)) === key,
      );
      if (!option?.selectable) return;
      onChange(optionSelection(option));
    }
    setOpen(false);
  };
  return (
    <div
      className={`model-picker ${compact ? "model-picker-compact" : ""}`}
      data-model-picker={label}
    >
      <Dropdown.Root open={open} onOpenChange={setOpen}>
        <Dropdown.Trigger asChild disabled={disabled}>
          <button
            type="button"
            className="model-picker-trigger"
            aria-label={label}
            title={modelSelectionLabel(value, options)}
            disabled={disabled}
          >
            <span>{modelSelectionLabel(value, options)}</span>
            <ChevronDown size={14} aria-hidden="true" />
          </button>
        </Dropdown.Trigger>
        <Dropdown.Portal>
          <Dropdown.Content
            className="model-picker-popover"
            aria-label={label}
            align="start"
            side={compact ? "top" : "bottom"}
            sideOffset={8}
            collisionPadding={12}
            sticky="always"
          >
            <div className="model-picker-heading">
              <Dropdown.Label>
                <strong>{label}</strong>
                <small>研究任务会记录实际使用的模型</small>
              </Dropdown.Label>
              <Dropdown.Item
                className="icon-button model-picker-refresh"
                aria-label="刷新模型列表"
                disabled={models.isFetching}
                onSelect={(event) => {
                  event.preventDefault();
                  void client.invalidateQueries({ queryKey: ["models"] });
                }}
              >
                {models.isFetching ? (
                  <LoaderCircle size={16} className="spin" />
                ) : (
                  <RefreshCw size={16} />
                )}
              </Dropdown.Item>
            </div>
            <Dropdown.RadioGroup value={modelKey(value)} onValueChange={select}>
              <Dropdown.RadioItem className="model-picker-auto" value="auto">
                <span className="model-picker-option-main">
                  <strong>Auto</strong>
                  <small>
                    优先使用服务端默认模型，否则使用账户中已验证的模型
                  </small>
                </span>
                <Dropdown.ItemIndicator className="model-picker-check">
                  <Check size={16} aria-hidden="true" />
                </Dropdown.ItemIndicator>
              </Dropdown.RadioItem>
              {builtins.length > 0 && (
                <ModelPickerGroup title="内置模型">
                  {builtins.map((option) => (
                    <ModelOptionRow
                      key={modelKey(optionSelection(option))}
                      option={option}
                    />
                  ))}
                </ModelPickerGroup>
              )}
              {custom.length > 0 && (
                <ModelPickerGroup title="自定义模型">
                  {custom.map((option) => (
                    <ModelOptionRow
                      key={modelKey(optionSelection(option))}
                      option={option}
                    />
                  ))}
                </ModelPickerGroup>
              )}
            </Dropdown.RadioGroup>
            {models.isPending && (
              <p className="model-picker-empty" role="status">
                正在读取模型列表…
              </p>
            )}
            {models.isError && (
              <p className="model-picker-error" role="alert">
                模型列表暂时无法读取，请刷新重试。
              </p>
            )}
            {!models.isPending && options.length === 0 && !models.isError && (
              <p className="model-picker-empty">
                暂无可用模型，请先在模型设置中添加 API Key。
              </p>
            )}
          </Dropdown.Content>
        </Dropdown.Portal>
      </Dropdown.Root>
    </div>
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
    <Dropdown.Group className="model-picker-group">
      <Dropdown.Label className="model-picker-group-label">
        {title}
      </Dropdown.Label>
      {children}
    </Dropdown.Group>
  );
}
