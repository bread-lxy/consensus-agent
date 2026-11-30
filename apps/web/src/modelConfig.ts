import type { ModelAdapter, ModelProfile } from "@consensus/contracts";
import type { ModelProviderSummary } from "./modelTypes";

type Protocol = "openai_compatible" | "anthropic_messages";
export interface ProviderPreset {
  adapter: ModelAdapter;
  name: string;
  protocol: Protocol;
  regions: { label: string; url: string }[];
}

export const providerPresets: ProviderPreset[] = [
  {
    adapter: "openai",
    name: "OpenAI",
    protocol: "openai_compatible",
    regions: [{ label: "官方接口", url: "https://api.openai.com/v1" }],
  },
  {
    adapter: "anthropic",
    name: "Anthropic",
    protocol: "anthropic_messages",
    regions: [{ label: "官方接口", url: "https://api.anthropic.com/v1" }],
  },
  {
    adapter: "moonshot",
    name: "Kimi / Moonshot",
    protocol: "openai_compatible",
    regions: [
      { label: "中国大陆", url: "https://api.moonshot.cn/v1" },
      { label: "国际", url: "https://api.moonshot.ai/v1" },
    ],
  },
  {
    adapter: "alibaba",
    name: "Qwen / 阿里云百炼",
    protocol: "openai_compatible",
    regions: [
      {
        label: "中国内地（北京）",
        url: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      },
      {
        label: "国际（新加坡）",
        url: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
      },
      {
        label: "美国（弗吉尼亚）",
        url: "https://dashscope-us.aliyuncs.com/compatible-mode/v1",
      },
    ],
  },
  {
    adapter: "deepseek",
    name: "DeepSeek",
    protocol: "openai_compatible",
    regions: [{ label: "官方接口", url: "https://api.deepseek.com" }],
  },
  {
    adapter: "openrouter",
    name: "OpenRouter",
    protocol: "openai_compatible",
    regions: [{ label: "官方接口", url: "https://openrouter.ai/api/v1" }],
  },
  {
    adapter: "generic",
    name: "自定义兼容接口",
    protocol: "openai_compatible",
    regions: [],
  },
];

export interface ModelForm {
  name: string;
  protocol: Protocol;
  adapter: ModelAdapter;
  baseUrl: string;
  fullUrl: boolean;
  modelId: string;
  displayName: string;
  apiKey: string;
  contextWindow: string;
  maxOutputTokens: string;
  tokenParameter: "auto" | "max_tokens" | "max_completion_tokens";
  thinking: "auto" | "enabled" | "disabled";
  reasoningEffort: string;
}

export const emptyModelForm: ModelForm = {
  name: "OpenAI",
  protocol: "openai_compatible",
  adapter: "openai",
  baseUrl: "https://api.openai.com/v1",
  fullUrl: false,
  modelId: "",
  displayName: "",
  apiKey: "",
  contextWindow: "",
  maxOutputTokens: "",
  tokenParameter: "auto",
  thinking: "auto",
  reasoningEffort: "",
};

export function clearProfileFields(form: ModelForm): ModelForm {
  return {
    ...form,
    contextWindow: "",
    maxOutputTokens: "",
    tokenParameter: "auto",
    thinking: "auto",
    reasoningEffort: "",
  };
}

/** Mirrors the server's path rule for display; the server still validates the URL. */
export function modelEndpoint(
  form: Pick<ModelForm, "baseUrl" | "protocol" | "fullUrl">,
): string {
  if (!form.baseUrl.trim()) return "填写请求地址后显示";
  if (form.fullUrl) return form.baseUrl.trim();
  try {
    const url = new URL(form.baseUrl.trim());
    const path = url.pathname.replace(/\/+$/, "");
    const suffix =
      form.protocol === "anthropic_messages"
        ? url.hostname === "api.anthropic.com" && !path
          ? "/v1/messages"
          : "/messages"
        : "/chat/completions";
    url.pathname = path.endsWith(
      form.protocol === "anthropic_messages"
        ? "/messages"
        : "/chat/completions",
    )
      ? path
      : path + suffix;
    return url.toString();
  } catch {
    return "请输入完整的 HTTP(S) 地址";
  }
}

export function formFromProvider(provider: ModelProviderSummary): ModelForm {
  return {
    ...emptyModelForm,
    name: provider.name,
    protocol: provider.protocol,
    adapter:
      provider.adapter ??
      (provider.protocol === "anthropic_messages" ? "anthropic" : "generic"),
    baseUrl: provider.baseUrl,
    fullUrl: provider.fullUrl,
    modelId: provider.modelId,
    displayName: provider.displayName,
    contextWindow: provider.profile?.contextWindow?.toString() ?? "",
    maxOutputTokens: provider.profile?.maxOutputTokens?.toString() ?? "",
    tokenParameter: provider.profile?.tokenParameter ?? "auto",
    thinking: provider.profile?.thinking ?? "auto",
    reasoningEffort: provider.profile?.reasoningEffort ?? "",
  };
}

export type ProfileField =
  | "contextWindow"
  | "maxOutputTokens"
  | "tokenParameter"
  | "thinking"
  | "reasoningEffort";

/** Apply only fields the user edited, including removal of a previous override. */
export function profileFromForm(
  form: ModelForm,
  original: ModelProfile | undefined,
  changed: ReadonlySet<ProfileField>,
): ModelProfile {
  const profile = { ...original };
  for (const field of ["contextWindow", "maxOutputTokens"] as const) {
    if (!changed.has(field)) continue;
    if (form[field]) profile[field] = Number(form[field]);
    else delete profile[field];
  }
  if (changed.has("tokenParameter")) {
    if (form.tokenParameter === "auto") delete profile.tokenParameter;
    else profile.tokenParameter = form.tokenParameter;
  }
  if (changed.has("thinking")) {
    if (form.thinking === "auto") delete profile.thinking;
    else profile.thinking = form.thinking;
  }
  if (changed.has("reasoningEffort")) {
    if (form.reasoningEffort.trim())
      profile.reasoningEffort = form.reasoningEffort.trim();
    else delete profile.reasoningEffort;
  }
  if (changed.has("contextWindow") || changed.has("maxOutputTokens")) {
    if (profile.contextWindow || profile.maxOutputTokens)
      profile.source = "manual";
    else delete profile.source;
    delete profile.sourceUrl;
    delete profile.observedAt;
  }
  return profile;
}

export const capabilityLabels: Record<string, string> = {
  toolCalling: "工具调用",
  streaming: "流式输出",
  longContext: "长上下文",
  vision: "图像输入",
  reasoning: "推理",
  structuredOutput: "结构化输出",
};

export const profileSourceLabels: Record<string, string> = {
  manual: "手动设置",
  provider: "服务商返回",
  catalog: "社区目录参考",
  probe: "连接测试",
};
