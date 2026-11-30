import { createAlibaba } from "@ai-sdk/alibaba";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createDeepSeek } from "@ai-sdk/deepseek";
import { createMoonshotAI } from "@ai-sdk/moonshotai";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { ModelProfile } from "@consensus/contracts";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { type LanguageModel, wrapLanguageModel } from "ai";
import { ModelAccessError } from "../model-errors.js";
import {
  type BeforeModelRequest,
  createModelFetch,
  type ModelFetch,
  validateModelUrl,
} from "./model-network.js";

export interface ModelConnection {
  protocol: "openai_compatible" | "anthropic_messages";
  adapter?:
    | "generic"
    | "openai"
    | "anthropic"
    | "moonshot"
    | "alibaba"
    | "deepseek"
    | "openrouter";
  baseUrl: string;
  fullUrl?: boolean;
  apiKey: string;
  model: string;
  profile?: ModelProfile;
  /** Administrator-owned, zero-price inference only. Never inferred from a model label. */
  freeOnly?: boolean;
}

export function modelEndpoint(connection: ModelConnection): string {
  const url = validateModelUrl(connection.baseUrl);
  if (connection.fullUrl) return connection.baseUrl;
  const path = url.pathname.replace(/\/+$/, "");
  if (connection.protocol === "anthropic_messages") {
    // Preserve existing official Anthropic configurations that used the host alone.
    const root = !path && url.hostname === "api.anthropic.com" ? "/v1" : path;
    url.pathname = root.endsWith("/messages") ? root : `${root}/messages`;
  } else {
    url.pathname = path.endsWith("/chat/completions")
      ? path
      : `${path}/chat/completions`;
  }
  return url.href;
}

/** A budget is an application choice constrained by known model limits. */
export function effectiveOutputTokens(
  connection: ModelConnection,
  requested = 4096,
): number {
  if (!Number.isSafeInteger(requested) || requested < 16)
    throw new Error("模型输出预算必须是至少 16 的整数");
  const limit = connection.profile?.maxOutputTokens;
  const contextLimit = connection.profile?.contextWindow;
  const value = Math.min(
    requested,
    limit ?? requested,
    contextLimit == null ? requested : Math.max(16, contextLimit - 2048),
  );
  if (value < 16) throw new Error("模型最大输出不能低于 16 token");
  return value;
}

/** One SDK model factory is shared by validation, research, reviews, and titles. */
export function createModel(
  connection: ModelConnection,
  options: {
    beforeRequest?: BeforeModelRequest;
    /** Test transport; production always uses the public-address-only transport. */
    fetch?: ModelFetch;
  } = {},
): LanguageModel {
  const endpoint = modelEndpoint(connection);
  const adapter =
    connection.adapter ??
    (connection.protocol === "anthropic_messages" ? "anthropic" : "generic");
  if (
    (adapter === "anthropic") !==
    (connection.protocol === "anthropic_messages")
  )
    throw new Error("所选供应商适配器与 API 格式不一致");
  if (
    connection.freeOnly &&
    (adapter !== "openrouter" ||
      !(
        connection.model.endsWith(":free") ||
        connection.model === "openrouter/free"
      ))
  )
    throw new Error("平台体验只允许使用 OpenRouter 免费模型");
  const transport = options.fetch
    ? async (...args: Parameters<ModelFetch>) => {
        await options.beforeRequest?.();
        return options.fetch!(...args);
      }
    : createModelFetch({ beforeRequest: options.beforeRequest });
  const fetch: ModelFetch = async (_input, init) => {
    const body =
      typeof init?.body === "string"
        ? adaptRequestBody(
            connection,
            JSON.parse(init.body) as Record<string, unknown>,
          )
        : undefined;
    const response = await transport(endpoint, {
      ...init,
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: "error",
    });
    if (connection.freeOnly && response.status === 429) {
      const now = Date.now();
      const retryAfter = response.headers.get("retry-after");
      const seconds = retryAfter?.trim() ? Number(retryAfter) : NaN;
      const retryAt = Number.isFinite(seconds)
        ? now + seconds * 1000
        : Date.parse(retryAfter ?? "");
      // OpenRouter reports the exhausted limit's reset as epoch milliseconds.
      const providerReset = Number(response.headers.get("x-ratelimit-reset"));
      const validTimes = [retryAt, providerReset].filter(
        (time) => time > now && Number.isFinite(new Date(time).getTime()),
      );
      const resetAt = new Date(
        validTimes.length ? Math.max(...validTimes) : now + 60_000,
      ).toISOString();
      await response.body?.cancel().catch(() => undefined);
      throw new ModelAccessError(
        "平台免费模型暂时限流，研究记录已保存，稍后可以继续。",
        "TRIAL_RATE_LIMIT",
        429,
        resetAt,
      );
    }
    if (connection.freeOnly && [402, 403, 404].includes(response.status)) {
      await response.body?.cancel().catch(() => undefined);
      throw new ModelAccessError(
        "平台免费模型当前不可用，请接入个人 API 或稍后重试。",
        "TRIAL_MODEL_UNAVAILABLE",
        503,
      );
    }
    // Provider errors can contain an echoed request. Keep the key out of SDK exceptions.
    if (!response.ok && connection.apiKey) {
      const text = (await response.text()).replaceAll(
        connection.apiKey,
        "[REDACTED]",
      );
      return new Response(text, {
        status: response.status,
        headers: response.headers,
      });
    }
    return response;
  };
  // Every SDK call is routed to endpoint by fetch, including nonstandard full URLs.
  const settings = {
    apiKey: connection.apiKey,
    baseURL: new URL(endpoint).origin,
    fetch,
  };
  const model =
    adapter === "openai"
      ? createOpenAI(settings).chat(connection.model)
      : adapter === "anthropic"
        ? createAnthropic(settings).messages(connection.model)
        : adapter === "moonshot"
          ? createMoonshotAI(settings).chatModel(connection.model)
          : adapter === "alibaba"
            ? createAlibaba(settings).chatModel(connection.model)
            : adapter === "deepseek"
              ? createDeepSeek(settings).chat(connection.model)
              : adapter === "openrouter"
                ? createOpenRouter(settings).chat(connection.model)
                : createOpenAICompatible({
                    ...settings,
                    name: "consensus",
                    includeUsage: true,
                  }).chatModel(connection.model);
  return wrapLanguageModel({
    model,
    middleware: {
      specificationVersion: "v4",
      transformParams: async ({ params }) => {
        const profile = connection.profile;
        const providerName =
          adapter === "moonshot"
            ? "moonshotai"
            : adapter === "generic"
              ? "consensus"
              : adapter;
        const providerOptions = { ...params.providerOptions };
        const configured = { ...providerOptions[providerName] };
        let reasoning = params.reasoning;
        if (profile?.reasoningEffort) {
          if (adapter === "alibaba" || adapter === "anthropic")
            reasoning = portableReasoning(profile.reasoningEffort);
          else if (adapter === "openrouter")
            configured.reasoning = { effort: profile.reasoningEffort };
          else configured.reasoningEffort = profile.reasoningEffort;
        }
        if (profile?.thinking && profile.thinking !== "auto") {
          const enabled = profile.thinking === "enabled";
          if (adapter === "alibaba") configured.enableThinking = enabled;
          else if (adapter === "deepseek" || adapter === "moonshot")
            configured.thinking = { type: profile.thinking };
          else if (adapter === "openrouter")
            configured.reasoning = {
              ...(typeof configured.reasoning === "object"
                ? configured.reasoning
                : {}),
              enabled,
            };
          else if (adapter === "anthropic")
            reasoning = enabled ? (reasoning ?? "medium") : "none";
          else
            configured.reasoningEffort = enabled
              ? (configured.reasoningEffort ?? "medium")
              : "none";
        }
        providerOptions[providerName] = configured;
        const maxOutputTokens = effectiveOutputTokens(
          connection,
          params.maxOutputTokens ?? 4096,
        );
        const contextWindow = profile?.contextWindow;
        if (
          contextWindow != null &&
          Buffer.byteLength(
            JSON.stringify({ prompt: params.prompt, tools: params.tools }),
            "utf8",
          ) +
            maxOutputTokens +
            1024 >
            contextWindow
        )
          throw new ModelAccessError(
            "当前输入按保守估算可能超过模型上下文上限，请缩小研究范围或选择更大上下文模型。",
            "MODEL_CONTEXT_LIMIT",
          );
        return {
          ...params,
          providerOptions,
          reasoning,
          maxOutputTokens,
        };
      },
    },
  });
}

function portableReasoning(effort: string) {
  switch (effort) {
    case "none":
    case "minimal":
    case "low":
    case "medium":
    case "high":
    case "xhigh":
    case "max":
      return effort;
    default:
      throw new Error(
        "该供应商的推理强度仅支持 none、minimal、low、medium、high、xhigh 或 max",
      );
  }
}

function adaptRequestBody(
  connection: ModelConnection,
  body: Record<string, unknown>,
) {
  const tokenParameter = connection.profile?.tokenParameter;
  if (
    connection.protocol === "openai_compatible" &&
    tokenParameter &&
    tokenParameter !== "auto"
  ) {
    const tokens = body.max_completion_tokens ?? body.max_tokens;
    delete body.max_tokens;
    delete body.max_completion_tokens;
    if (tokens !== undefined) body[tokenParameter] = tokens;
  }
  if (connection.freeOnly) {
    // Do not allow model routing or plugins to introduce a paid request.
    delete body.models;
    delete body.route;
    body.plugins = [];
    body.provider = {
      max_price: { prompt: 0, completion: 0, request: 0 },
      allow_fallbacks: false,
    };
  }
  return body;
}
