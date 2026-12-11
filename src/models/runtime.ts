import type { Model, SimpleStreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { streamSimple as completions } from "@earendil-works/pi-ai/api/openai-completions";
import { streamSimple as responses } from "@earendil-works/pi-ai/api/openai-responses";
import { streamSimple as anthropic } from "@earendil-works/pi-ai/api/anthropic-messages";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { catalogModels } from "./catalog.js";
import { createGuardedFetch, createInferenceFetch, type Resolver, type Sender, type ModelHttpEvent } from "./network.js";
import { ModelError } from "./errors.js";
import { redactStream } from "./stream.js";
import type { ResolvedConnection, SupportedApi } from "./types.js";

export interface ModelRequestEvent extends ModelHttpEvent { ownerId: string; connectionId: string; provider: string; model: string }
export interface NetworkDependencies {
  resolve?: Resolver; send?: Sender;
  beforeRequest?: (signal: AbortSignal) => Promise<void>;
  observe?: (event: ModelRequestEvent) => void;
}

export async function createModelRuntime(selected: ResolvedConnection, network: NetworkDependencies = {}) {
  if (!selected.apiKey.trim()) throw new ModelError("MODEL_KEY_REQUIRED", "请配置模型密钥。");
  const connection = selected.connection;
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
  });
  const transport = createGuardedFetch({
    ...network,
    secrets: [selected.apiKey],
    beforeRequest: async signal => { await network.beforeRequest?.(signal); await selected.beforeRequest?.(); },
    observe: event => network.observe?.({ ...event,
      headers: event.headers ? Object.fromEntries(Object.entries(event.headers).map(([key, value]) => [key, value.replaceAll(selected.apiKey, "[redacted]")])) : undefined,
      ownerId: connection.ownerId, connectionId: connection.id, provider: connection.providerId, model: connection.modelId }),
  });
  const fetch = createInferenceFetch(connection.baseUrl, connection.fullUrl, transport,
    selected.source === "trial" ? connection.modelId : undefined);
  const native = connection.source === "builtin"
    ? catalogModels(connection.providerId).find(m => m.id === connection.modelId)
    : undefined;
  const compat = { ...connection.profile.compat };
  // A connection always names one model; suppress catalog-defined fallback models.
  delete (compat as Record<string, unknown>).allowedFallbackModels;
  const definition = {
    ...native,
    id: connection.modelId, name: connection.name, api: connection.api,
    baseUrl: connection.fullUrl ? new URL(connection.baseUrl).origin : connection.api === "anthropic-messages" ? connection.baseUrl.replace(/\/v1\/?$/, "") : connection.baseUrl,
    contextWindow: connection.profile.contextWindow, maxTokens: connection.profile.maxTokens,
    reasoning: connection.profile.reasoning, input: connection.profile.input, compat,
    cost: connection.profile.pricing ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const stream = (model: Model<SupportedApi>, context: TranscriptContext, options?: SimpleStreamOptions) => {
    const guardedOptions: SimpleStreamOptions = {
      ...options, apiKey: selected.apiKey, fetch,
      transport: "sse", maxRetries: 0, timeoutMs: 300_000,
      // Pi may receive a larger output limit from a caller; enforce the selected model's limit.
      maxTokens: Math.min(options?.maxTokens ?? model.maxTokens, model.maxTokens),
    };
    switch (model.api) {
      case "openai-completions": return completions(model as Model<"openai-completions">, context, guardedOptions);
      case "openai-responses": return responses(model as Model<"openai-responses">, context, guardedOptions);
      case "anthropic-messages": return anthropic(model as Model<"anthropic-messages">, context, guardedOptions);
    }
  };
  runtime.registerProvider(connection.providerId, {
    name: connection.name, baseUrl: definition.baseUrl, api: connection.api,
    models: [definition],
    streamSimple: (model, context, options) => redactStream(stream(model as Model<SupportedApi>, context, options), selected.apiKey, model),
  });
  try {
    await runtime.setRuntimeApiKey(connection.providerId, selected.apiKey);
  } catch {
    // Pi synchronization errors can carry a credential object; do not expose it.
    throw new ModelError("MODEL_AUTH_CONFIGURATION_FAILED", "模型认证配置失败。");
  }
  const model = runtime.getModel(connection.providerId, connection.modelId);
  if (!model) throw new ModelError("MODEL_NOT_FOUND", "所选模型不存在。");
  return { modelRuntime: runtime, model };
}
