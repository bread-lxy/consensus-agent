// 选单结构及样式直接迁移自旧主分支 986f902 的 ModelPicker。
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, LoaderCircle, RefreshCw } from "lucide-react";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import * as Dropdown from "@radix-ui/react-dropdown-menu";
import type { PublicConnection } from "@consensus/web-client";
import { client } from "./api";
import "./ModelPicker.css";
import "./ModelSettings.css";
type ModelOption = PublicConnection & { selectable: boolean; displayName: string; providerName: string; capabilities: Record<string, boolean> };
const capabilityLabels: Record<string, string> = { toolCalling: "工具", streaming: "流式", longContext: "长上下文", vision: "图像", reasoning: "推理" };
function ModelOptionRow({ option }: { option: ModelOption }) {
  return (
    <Dropdown.RadioItem
      className="model-picker-option"
      value={option.id}
      disabled={!option.selectable}
      title={option.selectable ? option.modelId : "模型尚未通过 Agent 能力验证"}
    >
      <span className="model-picker-option-main">
        <strong>{option.displayName || option.modelId}</strong>
        <small>
          {option.providerName} · {option.modelId}
        </small>
        <span className="model-picker-option-meta">
          <em>
            账户模型
          </em>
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

export function ModelPicker({ value, onChange, disabled = false, compact = false, label = "选择模型" }: { value: string; onChange: (selection: string) => void; disabled?: boolean; compact?: boolean; label?: string }) {
  const [open, setOpen] = useState(false), queries = useQueryClient(), navigate = useNavigate();
  const providers = useQuery({ queryKey: ["models"], queryFn: () => client.connections(), staleTime: 15_000 });
  const status = useQuery({ queryKey: ["model-auto"], queryFn: () => client.autoStatus(), staleTime: 15_000 });
  const options: ModelOption[] = (providers.data ?? []).map(model => ({ ...model, displayName: model.profile.displayName || model.modelId, providerName: model.name, selectable: Boolean(model.enabled && model.verifiedAt), capabilities: { toolCalling: true, streaming: true, vision: model.profile.input.includes("image"), reasoning: model.profile.reasoning } }));
  const custom = options;
  const models = { isPending: providers.isPending || status.isPending, isFetching: providers.isFetching || status.isFetching, isError: providers.isError || status.isError, data: { models: options, auto: status.data } };
  const selectionLabel = value === "auto" ? `Auto${status.data?.available ? ` · ${status.data.displayName || status.data.modelId}` : " · 自动选择"}` : options.find(item => item.id === value)?.displayName ?? "模型连接不可用";
  const select = (key: string) => { if (key === "auto" || options.some(item => item.id === key && item.selectable)) onChange(key); setOpen(false); };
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
            title={selectionLabel}
            disabled={disabled}
          >
            <span>{selectionLabel}</span>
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
                  void queries.invalidateQueries({ queryKey: ["models"] });
                  void queries.invalidateQueries({ queryKey: ["model-auto"] });
                }}
              >
                {models.isFetching ? (
                  <LoaderCircle size={16} className="spin" />
                ) : (
                  <RefreshCw size={16} />
                )}
              </Dropdown.Item>
            </div>
            <Dropdown.RadioGroup value={value} onValueChange={select}>
              <Dropdown.RadioItem
                className="model-picker-auto"
                value="auto"
                disabled={
                  models.data?.auto?.available === false
                }
              >
                <span className="model-picker-option-main">
                  <strong>Auto</strong>
                  <small>账户默认模型 → 平台免费体验</small>
                  {models.data?.auto && <small>{models.data.auto.available ? `${models.data.auto.displayName || models.data.auto.modelId} · ${models.data.auto.source === "personal" ? "账户 API" : "平台免费体验"}` : models.data.auto.message}</small>}
                  {models.data?.auto?.remainingRequests !== undefined && <small>平台共享今日剩余请求：{models.data.auto.remainingRequests} 次</small>}
                </span>
                <Dropdown.ItemIndicator className="model-picker-check">
                  <Check size={16} aria-hidden="true" />
                </Dropdown.ItemIndicator>
              </Dropdown.RadioItem>
              {custom.length > 0 && (
                <ModelPickerGroup title="账户模型">
                  {custom.map((option) => (
                    <ModelOptionRow
                      key={option.id}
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
            {!models.isPending &&
              options.length === 0 &&
              !models.isError &&
              !models.data?.auto?.available && (
                <p className="model-picker-empty">
                  暂无可用模型，请先在模型设置中添加 API Key。
                </p>
              )}
            <div className="model-picker-footer">
              <Dropdown.Item
                className="text-button"
                onSelect={() => {
                  setOpen(false);
                  navigate("/models");
                }}
              >
                模型设置
              </Dropdown.Item>

            </div>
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
    <Dropdown.Group className="model-picker-group" aria-label={title}>
      <Dropdown.Label className="model-picker-group-label">
        {title}
      </Dropdown.Label>
      {children}
    </Dropdown.Group>
  );
}
