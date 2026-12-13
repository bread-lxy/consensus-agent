import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import type { Api, Model } from "@earendil-works/pi-ai";
import { invalid } from "./errors.js";
import { validateModelUrl } from "./network.js";
import type { ConnectionDefinition, ParsedDraft, SupportedApi, ModelProfile } from "./types.js";

const presets = [
  { id: "openai", name: "OpenAI", api: "openai-responses", regions: [
    { id: "global", name: "官方接口", providerId: "openai", baseUrl: "https://api.openai.com/v1" },
  ] },
  { id: "anthropic", name: "Anthropic", api: "anthropic-messages", regions: [
    { id: "global", name: "官方接口", providerId: "anthropic", baseUrl: "https://api.anthropic.com" },
  ] },
  { id: "moonshotai", name: "Kimi / Moonshot", api: "openai-completions", regions: [
    { id: "cn", name: "中国大陆", providerId: "moonshotai-cn", baseUrl: "https://api.moonshot.cn/v1" },
    { id: "global", name: "国际", providerId: "moonshotai", baseUrl: "https://api.moonshot.ai/v1" },
  ] },
  { id: "qwen", name: "Qwen / 阿里云百炼", api: "openai-completions", regions: [
    { id: "cn", name: "中国内地（北京）", providerId: "qwen-payg-cn", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1" },
    { id: "sg", name: "国际（新加坡）", providerId: "qwen-payg-sg", baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1" },
    { id: "us", name: "美国（弗吉尼亚）", providerId: "qwen-payg-us", baseUrl: "https://dashscope-us.aliyuncs.com/compatible-mode/v1" },
  ] },
  { id: "deepseek", name: "DeepSeek", api: "openai-completions", regions: [
    { id: "global", name: "官方接口", providerId: "deepseek", baseUrl: "https://api.deepseek.com" },
  ] },
  { id: "openrouter", name: "OpenRouter", api: "openai-completions", regions: [
    { id: "global", name: "官方接口", providerId: "openrouter", baseUrl: "https://openrouter.ai/api/v1" },
  ] },
] as const;

export function catalogModels(provider: string): Model<Api>[] {
  // Unknown provider identifiers have no catalog; Qwen subscriptions are not pay-as-you-go.
  try { return getBuiltinModels(provider as Parameters<typeof getBuiltinModels>[0]); }
  catch { return []; }
}
export function listPresets() {
  return presets.map(p => ({
    ...p,
    regions: p.regions.map(region => ({
      ...region,
      models: catalogModels(region.providerId).filter(m =>
        ["openai-completions", "openai-responses", "anthropic-messages"].includes(m.api)
      ).map(m => ({ id: m.id, name: m.name, profile: profileFromModel(m) })),
    })),
  }));
}
function profileFromModel(model: Model<Api>): ModelProfile {
  return {
    contextWindow: model.contextWindow, maxTokens: model.maxTokens,
    reasoning: model.reasoning, input: model.input, compat: model.compat,
    source: "catalog", pricing: model.cost,
  };
}
export function resolveEndpoint(draft: ParsedDraft): { providerId: string; baseUrl: string; api: SupportedApi } {
  if (draft.source === "custom") {
    if (!draft.api || !draft.baseUrl) invalid("自定义连接必须填写协议和 baseUrl。");
    return { providerId: "", api: draft.api, baseUrl: validateModelUrl(draft.baseUrl).toString() };
  }
  const preset = presets.find(p => p.id === draft.providerId);
  if (!preset) invalid("请选择支持的内置供应商。");
  const region = preset.regions.find(r => r.id === (draft.regionId ?? preset.regions[0].id));
  if (!region) invalid("所选地区不属于该供应商。");
  if (draft.baseUrl || draft.api || draft.fullUrl) invalid("内置连接使用预设地址和协议；其他地址请创建自定义连接。");
  return { providerId: region.providerId, api: preset.api, baseUrl: region.baseUrl };
}

export function normalizeConnection(ownerId: string, id: string, draft: ParsedDraft): ConnectionDefinition {
  const endpoint = resolveEndpoint(draft);
  const model = draft.source === "builtin"
    ? catalogModels(endpoint.providerId).find(m => m.id === draft.modelId)
    : undefined;
  const known = model ? profileFromModel(model) : undefined;
  const overrides = draft.profile;
  const contextWindow = overrides?.contextWindow ?? known?.contextWindow;
  const maxTokens = overrides?.maxTokens ?? known?.maxTokens;
  if (!contextWindow || !maxTokens) invalid("缺少上下文长度或最大输出长度，请根据服务商文档填写。");
  if (maxTokens > contextWindow || contextWindow < 4) invalid("模型容量无效：最大输出长度不能超过上下文长度。");
  if (overrides?.compat && endpoint.api !== "openai-completions") invalid("这些兼容选项仅适用于 OpenAI Chat Completions。");
  return {
    id, ownerId, source: draft.source, name: draft.name,
    providerId: draft.source === "custom" ? "custom-" + id : endpoint.providerId,
    modelId: draft.modelId, api: (model?.api ?? endpoint.api) as SupportedApi,
    baseUrl: endpoint.baseUrl, fullUrl: draft.fullUrl, enabled: draft.enabled,
    profile: {
      contextWindow, maxTokens, reasoning: overrides?.reasoning ?? known?.reasoning ?? false,
      thinkingLevel: overrides?.thinkingLevel, displayName: overrides?.displayName,
      input: overrides?.input ?? known?.input ?? ["text"],
      compat: { ...known?.compat, ...overrides?.compat },
      source: overrides && Object.keys(overrides).length ? "manual" : known ? "catalog" : "manual",
      pricing: known?.pricing ?? null,
    },
  };
}
