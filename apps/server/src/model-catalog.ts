import type {
  ModelDiscoveryInput,
  ModelDiscoveryResult,
  ModelProfile,
} from "@consensus/contracts";
import { z } from "zod";
import snapshot from "./model-catalog.snapshot.json" with { type: "json" };
import { createModelFetch, validateModelUrl } from "./runtime/model-network.js";

interface CatalogModel {
  contextWindow?: number;
  maxOutputTokens?: number;
  toolCalling?: boolean;
  structuredOutput?: boolean;
  vision?: boolean;
  reasoning?: boolean;
}

function catalogProvider(
  input: Pick<ModelDiscoveryInput, "adapter" | "protocol" | "baseUrl">,
): string | null {
  const adapter =
    input.adapter ??
    (input.protocol === "anthropic_messages" ? "anthropic" : "generic");
  const host = new URL(input.baseUrl).hostname;
  if (adapter === "generic" || adapter === "openrouter") return null;
  if (adapter === "moonshot")
    return host === "api.moonshot.cn" ? "moonshotai-cn" : "moonshotai";
  if (adapter === "alibaba") {
    const china =
      host === "dashscope.aliyuncs.com" ||
      host === "coding.dashscope.aliyuncs.com" ||
      host.includes("cn-beijing.maas.aliyuncs.com");
    const plan = host.startsWith("coding")
      ? "-coding-plan"
      : host.startsWith("token-plan.")
        ? "-token-plan"
        : "";
    return `alibaba${plan}${china ? "-cn" : ""}`;
  }
  return adapter;
}

/** A fixed, licensed catalog snapshot supplies reference limits only for the chosen native provider. */
export function catalogModelProfile(
  input: Pick<ModelDiscoveryInput, "adapter" | "protocol" | "baseUrl">,
  modelId: string,
): ModelProfile | undefined {
  const provider = catalogProvider(input);
  if (!provider) return undefined;
  const providers = snapshot.providers as Record<
    string,
    Record<string, CatalogModel>
  >;
  const model = providers[provider]?.[modelId];
  if (!model) return undefined;
  const support = (value: boolean | undefined) =>
    value === undefined
      ? ("unknown" as const)
      : value
        ? ("supported" as const)
        : ("unsupported" as const);
  return {
    contextWindow: model.contextWindow ?? null,
    maxOutputTokens: model.maxOutputTokens ?? null,
    source: "catalog",
    sourceUrl: snapshot.source,
    observedAt: snapshot.retrievedAt,
    features: {
      streaming: "unknown",
      toolCalling: support(model.toolCalling),
      structuredOutput: support(model.structuredOutput),
      vision: support(model.vision),
      reasoning: support(model.reasoning),
    },
    notes: [
      `models.dev 社区目录快照（${snapshot.retrievedAt.slice(0, 10)}，MIT）；限额与能力来自社区维护的参考声明。`,
    ],
  };
}

export function withCatalogProfile(
  input: Pick<ModelDiscoveryInput, "adapter" | "protocol" | "baseUrl">,
  modelId: string,
  providerProfile?: ModelProfile,
): ModelProfile {
  const catalog = catalogModelProfile(input, modelId);
  if (!catalog) return providerProfile ?? {};
  if (!providerProfile) return catalog;
  const declared = Object.fromEntries(
    Object.entries(providerProfile.features ?? {}).filter(
      ([, value]) => value && value !== "unknown",
    ),
  );
  const hasProviderMetadata =
    providerProfile.contextWindow != null ||
    providerProfile.maxOutputTokens != null ||
    Object.keys(declared).length > 0;
  const source = hasProviderMetadata ? providerProfile : catalog;
  return {
    ...catalog,
    ...source,
    contextWindow: providerProfile.contextWindow ?? catalog.contextWindow,
    maxOutputTokens: providerProfile.maxOutputTokens ?? catalog.maxOutputTokens,
    features: { ...catalog.features, ...declared },
    notes: [
      ...new Set([
        ...(providerProfile.notes ?? []),
        ...(catalog.notes ?? []),
        "服务商明确声明的字段优先；缺失字段使用目录参考值。流式输出与工具往返由连接测试单独验证。",
      ]),
    ].slice(0, 12),
  };
}

const Metadata = z.object({
  id: z.string().min(1).max(300),
  name: z.string().max(160).optional(),
  display_name: z.string().max(160).optional(),
  context_window: z.number().int().positive().max(100_000_000).optional(),
  context_length: z.number().int().positive().max(100_000_000).optional(),
  max_output_tokens: z.number().int().positive().max(100_000_000).optional(),
  supports_image_in: z.boolean().optional(),
  supports_reasoning: z.boolean().optional(),
  input_modalities: z.array(z.string()).optional(),
  supported_parameters: z.array(z.string()).optional(),
  effort: z
    .object({ supported_levels: z.array(z.string()).optional() })
    .optional(),
  architecture: z
    .object({ input_modalities: z.array(z.string()).optional() })
    .optional(),
  top_provider: z
    .object({
      context_length: z
        .number()
        .int()
        .positive()
        .max(100_000_000)
        .nullable()
        .optional(),
      max_completion_tokens: z
        .number()
        .int()
        .positive()
        .max(100_000_000)
        .nullable()
        .optional(),
    })
    .optional(),
});

/** Discovery reports provider claims. Only the separate round-trip probe verifies behavior. */
export function profileFromMetadata(
  raw: unknown,
  sourceUrl: string,
): ModelDiscoveryResult["models"][number] | null {
  const parsed = Metadata.safeParse(raw);
  if (!parsed.success) return null;
  const model = parsed.data;
  const parameters = model.supported_parameters;
  const modalities =
    model.input_modalities ?? model.architecture?.input_modalities;
  const vision =
    model.supports_image_in ??
    (modalities ? modalities.includes("image") : undefined);
  const reasoning =
    model.supports_reasoning ??
    (model.effort?.supported_levels?.length ? true : undefined) ??
    (parameters
      ? parameters.includes("reasoning") ||
        parameters.includes("reasoning_effort")
      : undefined);
  const support = (value: boolean | undefined) =>
    value === undefined
      ? ("unknown" as const)
      : value
        ? ("supported" as const)
        : ("unsupported" as const);
  const profile: ModelProfile = {
    contextWindow:
      model.context_window ??
      model.context_length ??
      model.top_provider?.context_length ??
      null,
    maxOutputTokens:
      model.max_output_tokens ??
      model.top_provider?.max_completion_tokens ??
      null,
    source: "provider",
    sourceUrl,
    observedAt: new Date().toISOString(),
    features: {
      streaming: "unknown",
      toolCalling: support(
        parameters ? parameters.includes("tools") : undefined,
      ),
      structuredOutput: support(
        parameters
          ? parameters.includes("structured_outputs") ||
              parameters.includes("response_format")
          : undefined,
      ),
      vision: support(vision),
      reasoning: support(reasoning),
    },
  };
  return { id: model.id, name: model.name ?? model.display_name, profile };
}

export function modelDiscoveryEndpoint(
  input: Pick<ModelDiscoveryInput, "baseUrl" | "protocol" | "fullUrl">,
): string {
  const url = validateModelUrl(input.baseUrl);
  let path = url.pathname.replace(/\/+$/, "");
  if (input.fullUrl) {
    if (!/\/(?:chat\/completions|messages)$/.test(path))
      throw new Error(
        "此完整请求地址无法自动确定模型列表地址，请手动填写模型 ID",
      );
    path = path.replace(/\/(?:chat\/completions|messages)$/, "");
  }
  if (
    input.protocol === "anthropic_messages" &&
    !path &&
    url.hostname === "api.anthropic.com"
  )
    path = "/v1";
  url.pathname = path.endsWith("/models") ? path : `${path}/models`;
  return url.toString();
}

export async function discoverModels(
  input: ModelDiscoveryInput,
): Promise<ModelDiscoveryResult> {
  try {
    const endpoint = modelDiscoveryEndpoint(input);
    const headers: Record<string, string> =
      input.protocol === "anthropic_messages"
        ? { "x-api-key": input.apiKey, "anthropic-version": "2023-06-01" }
        : { authorization: `Bearer ${input.apiKey}` };
    const response = await createModelFetch()(endpoint, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return {
        models: [],
        error: `模型列表接口返回 HTTP ${response.status}`,
        message: "仍可手动填写模型 ID，并通过连接测试验证。",
      };
    }
    const payload = z
      .object({ data: z.array(z.unknown()).max(20_000) })
      .safeParse(await response.json());
    if (!payload.success)
      return {
        models: [],
        message: "服务未返回标准模型列表，请手动填写模型 ID。",
      };
    // Query strings may carry tenant identifiers or credentials; keep only the public endpoint as provenance.
    const sourceUrl = new URL(endpoint);
    sourceUrl.search = "";
    const models = new Map<string, ModelDiscoveryResult["models"][number]>();
    for (const raw of payload.data.data) {
      const entry = profileFromMetadata(raw, sourceUrl.toString());
      if (entry)
        models.set(entry.id, {
          ...entry,
          profile: withCatalogProfile(input, entry.id, entry.profile),
        });
      if (models.size >= 500) break;
    }
    return {
      models: [...models.values()],
      message: models.size
        ? "能力和限额来自服务商声明；工具调用与流式输出会在保存时单独验证。未列出的模型仍可手动填写。"
        : "服务没有提供可识别的模型信息，请手动填写模型 ID。",
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      models: [],
      error: message.replaceAll(input.apiKey, "[REDACTED]").slice(0, 500),
      message: "模型列表读取失败，仍可手动填写模型 ID。",
    };
  }
}

/** Explicit user settings win; missing metadata remains unknown, never guessed from a model name. */
export function mergeModelProfile(
  discovered?: ModelProfile,
  configured?: ModelProfile,
): ModelProfile {
  const defined = Object.fromEntries(
    Object.entries(configured ?? {}).filter(([, value]) => value !== undefined),
  );
  const refreshMetadata =
    discovered && configured?.source && configured.source !== "manual";
  return {
    ...(refreshMetadata
      ? { ...defined, ...discovered }
      : { ...discovered, ...defined }),
    ...(configured?.tokenParameter
      ? { tokenParameter: configured.tokenParameter }
      : {}),
    ...(configured?.thinking ? { thinking: configured.thinking } : {}),
    ...(configured?.reasoningEffort
      ? { reasoningEffort: configured.reasoningEffort }
      : {}),
    features: { ...configured?.features, ...discovered?.features },
  };
}
