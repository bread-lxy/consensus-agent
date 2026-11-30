import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from "node:crypto";
import type {
  ModelAdapter,
  ModelCapabilities,
  ModelDiscoveryInput,
  ModelOption,
  ModelProfile,
  ModelProviderInput,
  ModelProviderProtocol,
  ModelProviderPublic,
  ModelSelection,
  ModelVerification,
} from "@consensus/contracts";
import { isStepCount, streamText, tool } from "ai";
import { z } from "zod";
import type { ModelProviderRecord, Repository } from "./db/repository.js";
import {
  catalogModelProfile,
  discoverModels,
  mergeModelProfile,
} from "./model-catalog.js";
import { createModel, effectiveOutputTokens } from "./runtime/model-factory.js";

const SETTING_KEY = "model-registry:v1";
const DEFAULT_CAPABILITIES: ModelCapabilities = {
  streaming: false,
  toolCalling: false,
  longContext: false,
  vision: false,
  reasoning: false,
};
type StoredProvider = ModelProviderPublic & { encryptedApiKey: string };
type RegistryPayload = { providers: StoredProvider[] };

export interface BuiltinModel {
  id: string;
  displayName: string;
  providerId?: string;
  providerName?: string;
  protocol?: ModelProviderProtocol;
  baseUrl?: string;
  hasApiKey?: boolean;
  capabilities?: Partial<ModelCapabilities>;
  adapter?: ModelAdapter;
  profile?: ModelProfile;
}

export interface ModelTestResult {
  ok: boolean;
  capabilities: ModelCapabilities;
  error: string | null;
  profile: ModelProfile;
  verification: ModelVerification;
}

function keyFromSecret(secret: string) {
  return createHash("sha256")
    .update(secret)
    .update("\0model-provider")
    .digest();
}

function encrypt(value: string, secret: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyFromSecret(secret), iv);
  const ciphertext = Buffer.concat([
    cipher.update(value, "utf8"),
    cipher.final(),
  ]);
  return [iv, cipher.getAuthTag(), ciphertext]
    .map((part) => part.toString("base64url"))
    .join(".");
}

function decrypt(value: string, secret: string) {
  const [ivText, tagText, dataText] = value.split(".");
  if (!ivText || !tagText || !dataText) throw new Error("模型密钥存储格式无效");
  const decipher = createDecipheriv(
    "aes-256-gcm",
    keyFromSecret(secret),
    Buffer.from(ivText, "base64url"),
  );
  decipher.setAuthTag(Buffer.from(tagText, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(dataText, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function safeError(error: unknown, secret: string) {
  return errorMessage(error).replaceAll(secret, "[REDACTED]").slice(0, 1000);
}

function hasValidVerification(provider: ModelProviderRecord) {
  return (
    (provider.configuration?.verification
      ? provider.configuration.verification.status === "passed"
      : Boolean(
          provider.verifiedAt &&
            !provider.lastError &&
            provider.status !== "verification_failed",
        )) &&
    provider.capabilities.streaming &&
    provider.capabilities.toolCalling
  );
}

/**
 * Stores account-scoped providers in model_providers while keeping API keys
 * AES-GCM encrypted. The registry never returns encrypted or plaintext keys
 * to the browser.
 */
export class ModelRegistry {
  constructor(
    private readonly repo: Repository,
    private readonly secret: string,
  ) {
    if (secret.length < 32)
      throw new Error("模型密钥加密需要至少 32 个字符的服务密钥");
  }

  private async readLegacy(): Promise<RegistryPayload> {
    const value = await this.repo.getSetting<RegistryPayload>(SETTING_KEY);
    if (!value || !Array.isArray(value.providers)) return { providers: [] };
    return value;
  }

  /** Copy the pre-account registry into the legacy account once. Ciphertext is
   * preserved because it is already encrypted with the same service secret. */
  async migrateLegacyProviders(ownerId: string) {
    const legacy = await this.readLegacy();
    for (const provider of legacy.providers) {
      if (await this.repo.getModelProvider(ownerId, provider.id)) continue;
      await this.repo.insertModelProvider({
        id: provider.id,
        ownerId,
        name: provider.name,
        protocol: provider.protocol,
        baseUrl: provider.baseUrl,
        fullUrl: provider.fullUrl ?? false,
        modelId: provider.modelId,
        displayName: provider.displayName,
        encryptedApiKey: provider.encryptedApiKey,
        enabled: provider.enabled,
        status: provider.status,
        capabilities: provider.capabilities,
        verifiedAt: provider.verifiedAt ? new Date(provider.verifiedAt) : null,
        lastError: provider.lastError,
        configuration: {
          adapter: provider.adapter,
          profile: provider.profile,
          verification: provider.verification,
        },
      });
    }
  }

  private toPublic(provider: ModelProviderRecord): ModelProviderPublic {
    return {
      id: provider.id,
      name: provider.name,
      protocol: provider.protocol as ModelProviderProtocol,
      adapter: provider.configuration?.adapter,
      profile: provider.configuration?.profile,
      verification: provider.configuration?.verification,
      baseUrl: provider.baseUrl,
      fullUrl: provider.fullUrl,
      modelId: provider.modelId,
      displayName: provider.displayName,
      enabled: provider.enabled,
      keyConfigured: Boolean(provider.encryptedApiKey),
      status: provider.status as ModelProviderPublic["status"],
      capabilities: provider.capabilities,
      verifiedAt: provider.verifiedAt?.toISOString() ?? null,
      lastError: provider.lastError,
    };
  }

  private async resolveProvider(ownerId: string, id: string) {
    return this.repo.getModelProvider(ownerId, id);
  }

  async listProviders(ownerId: string): Promise<ModelProviderPublic[]> {
    return (await this.repo.listModelProviders(ownerId)).map((row) =>
      this.toPublic(row),
    );
  }

  async getProvider(ownerId: string, id: string) {
    const provider = await this.resolveProvider(ownerId, id);
    return provider;
  }

  async apiKey(ownerId: string, id: string) {
    const provider = await this.resolveProvider(ownerId, id);
    return provider ? decrypt(provider.encryptedApiKey, this.secret) : null;
  }

  async setEnabled(ownerId: string, id: string, enabled: boolean) {
    const provider = await this.repo.getModelProvider(ownerId, id);
    if (!provider)
      throw Object.assign(new Error("自定义模型不存在"), { statusCode: 404 });
    const updated = await this.repo.updateModelProvider(ownerId, id, {
      enabled,
      status: !enabled
        ? "disabled"
        : hasValidVerification(provider)
          ? "available"
          : "verification_failed",
    });
    return this.toPublic(updated);
  }

  async update(
    ownerId: string,
    id: string,
    input: Partial<
      Pick<
        ModelProviderInput,
        | "protocol"
        | "name"
        | "baseUrl"
        | "modelId"
        | "displayName"
        | "enabled"
        | "fullUrl"
        | "adapter"
        | "profile"
      >
    > & { apiKey?: string },
  ) {
    const provider = await this.repo.getModelProvider(ownerId, id);
    if (!provider)
      throw Object.assign(new Error("自定义模型不存在"), { statusCode: 404 });
    const key = input.apiKey || decrypt(provider.encryptedApiKey, this.secret);
    const changed = Boolean(
      input.protocol ||
        input.baseUrl ||
        input.modelId ||
        input.apiKey ||
        input.fullUrl !== undefined ||
        input.adapter !== undefined ||
        input.profile !== undefined,
    );
    let capabilities = provider.capabilities;
    let verifiedAt = provider.verifiedAt;
    let status = provider.status;
    let lastError = provider.lastError;
    let encryptedApiKey = provider.encryptedApiKey;
    let configuration = provider.configuration;
    const connectionChanged = Boolean(
      input.protocol || input.baseUrl || input.modelId || input.adapter,
    );
    if (changed) {
      const result = await this.validate({
        protocol: (input.protocol ??
          provider.protocol) as ModelProviderProtocol,
        adapter: input.adapter ?? provider.configuration?.adapter,
        profile:
          input.profile ??
          (connectionChanged ? undefined : provider.configuration?.profile),
        name: input.name ?? provider.name,
        baseUrl: input.baseUrl ?? provider.baseUrl,
        modelId: input.modelId ?? provider.modelId,
        displayName: input.displayName ?? provider.displayName,
        fullUrl: input.fullUrl ?? provider.fullUrl,
        apiKey: key,
        enabled: input.enabled ?? provider.enabled,
      });
      if (!result.ok)
        throw Object.assign(new Error(result.error ?? "模型连接测试失败"), {
          statusCode: 422,
          details: result,
        });
      capabilities = result.capabilities;
      verifiedAt = new Date();
      status = (input.enabled ?? provider.enabled) ? "available" : "disabled";
      lastError = null;
      encryptedApiKey = encrypt(key, this.secret);
      configuration = {
        adapter: input.adapter ?? provider.configuration?.adapter,
        profile: result.profile,
        verification: result.verification,
      };
    }
    const enabled = input.enabled ?? provider.enabled;
    if (input.enabled !== undefined)
      status = input.enabled
        ? hasValidVerification({
            ...provider,
            configuration,
            capabilities,
            verifiedAt,
            lastError,
          })
          ? "available"
          : "verification_failed"
        : "disabled";
    const updated = await this.repo.updateModelProvider(ownerId, id, {
      name: input.name?.trim() || provider.name,
      protocol: input.protocol ?? provider.protocol,
      baseUrl: input.baseUrl ?? provider.baseUrl,
      modelId: input.modelId ?? provider.modelId,
      displayName: input.displayName?.trim() || provider.displayName,
      fullUrl: input.fullUrl ?? provider.fullUrl,
      capabilities,
      verifiedAt,
      status,
      lastError,
      encryptedApiKey,
      enabled,
      configuration,
    });
    return this.toPublic(updated);
  }

  async retest(ownerId: string, id: string) {
    const provider = await this.repo.getModelProvider(ownerId, id);
    if (!provider)
      throw Object.assign(new Error("自定义模型不存在"), { statusCode: 404 });
    const apiKey = decrypt(provider.encryptedApiKey, this.secret);
    const test = await this.validate({
      protocol: provider.protocol as ModelProviderProtocol,
      adapter: provider.configuration?.adapter,
      profile: provider.configuration?.profile,
      name: provider.name,
      baseUrl: provider.baseUrl,
      fullUrl: provider.fullUrl ?? false,
      modelId: provider.modelId,
      displayName: provider.displayName,
      apiKey,
      enabled: provider.enabled,
    });
    provider.capabilities = test.capabilities;
    provider.lastError = test.error;
    provider.verifiedAt = test.ok ? new Date() : null;
    provider.status = provider.enabled
      ? test.ok
        ? "available"
        : "verification_failed"
      : "disabled";
    const updated = await this.repo.updateModelProvider(ownerId, id, {
      capabilities: provider.capabilities,
      lastError: provider.lastError,
      verifiedAt: provider.verifiedAt,
      status: provider.status,
      configuration: {
        adapter: provider.configuration?.adapter,
        profile: test.profile,
        verification: test.verification,
      },
    });
    return { provider: this.toPublic(updated), test };
  }

  async remove(ownerId: string, id: string) {
    await this.repo.deleteModelProvider(ownerId, id);
  }

  async discover(input: ModelDiscoveryInput) {
    return discoverModels(input);
  }

  async validate(
    input: ModelProviderInput,
    options: { beforeRequest?: () => Promise<void>; freeOnly?: boolean } = {},
  ): Promise<ModelTestResult> {
    const capabilities = { ...DEFAULT_CAPABILITIES };
    let profile = input.profile ?? {};
    let streaming = false;
    let toolRoundTrip = false;
    let error: string | null = null;
    try {
      const discovered = await discoverModels(input);
      const metadata = discovered.models.find(
        (item) => item.id === input.modelId,
      )?.profile;
      profile = mergeModelProfile(
        metadata ?? catalogModelProfile(input, input.modelId),
        input.profile,
      );
      capabilities.longContext = (profile.contextWindow ?? 0) >= 32_768;
      capabilities.vision = profile.features?.vision === "supported";
      capabilities.reasoning = profile.features?.reasoning === "supported";
      const connection = {
        protocol: input.protocol,
        adapter: input.adapter,
        baseUrl: input.baseUrl,
        fullUrl: input.fullUrl,
        apiKey: input.apiKey,
        model: input.modelId,
        profile,
        freeOnly: options.freeOnly,
      };
      const model = createModel(connection, {
        beforeRequest: options.beforeRequest,
      });
      const requestChallenge = randomBytes(8).toString("hex");
      const responseChallenge = randomBytes(8).toString("hex");
      let executed = false;
      let finalText = "";
      const requestedTokens =
        capabilities.reasoning || profile.thinking === "enabled" ? 8192 : 4096;
      const maxOutputTokens = effectiveOutputTokens(
        connection,
        requestedTokens,
      );
      // The second request includes the SDK's complete assistant/tool messages,
      // including reasoning metadata required by thinking models.
      const result = streamText({
        model,
        prompt: `Connection test. Call probe_tool once with value "${requestChallenge}". Then reply with the exact receipt returned by the tool. Do not invent a receipt.`,
        tools: {
          probe_tool: tool({
            description:
              "Returns a test receipt. No external actions are performed.",
            inputSchema: z.object({ value: z.string() }),
            execute: async ({ value }) => {
              if (value !== requestChallenge)
                throw new Error("工具调用参数没有通过验证");
              if (executed)
                throw new Error(
                  "连接测试重复调用工具，请更换模型或调整推理设置",
                );
              executed = true;
              return { receipt: responseChallenge };
            },
          }),
        },
        toolChoice: "auto",
        stopWhen: isStepCount(2),
        maxOutputTokens,
        maxRetries: 0,
        abortSignal: AbortSignal.timeout(90_000),
      });
      for await (const part of result.fullStream) {
        if (part.type === "error") throw part.error;
        if (part.type === "text-delta") {
          if (part.text.trim()) streaming = true;
          finalText += part.text;
        }
        if (part.type === "tool-input-delta" && part.delta.trim())
          streaming = true;
        if (part.type === "tool-error") throw part.error;
      }
      const reason = await result.finishReason;
      if (reason === "length")
        throw new Error(
          `连接测试达到 ${maxOutputTokens} 个输出 Token 上限，未完成工具往返。请提高输出上限或调整思考设置；这不表示模型不支持工具。`,
        );
      if (!streaming)
        throw new Error("模型接口没有返回有效的流式文本或工具参数");
      if (!executed)
        throw new Error("模型没有执行测试工具，请确认模型支持工具调用");
      if (!finalText.includes(responseChallenge))
        throw new Error("模型未能读取工具返回结果并继续回答，工具往返验证失败");
      toolRoundTrip = true;
    } catch (cause) {
      error = safeError(cause, input.apiKey);
    }
    capabilities.streaming = streaming;
    capabilities.toolCalling = toolRoundTrip;
    const checkedAt = new Date().toISOString();
    profile = {
      ...profile,
      notes: [
        ...new Set([
          ...(profile.notes ?? []),
          "连接测试仅验证流式输出和工具往返；上下文与输出限额未做边界压力测试。",
        ]),
      ].slice(0, 12),
      features: {
        ...profile.features,
        streaming: streaming ? "supported" : "unknown",
        toolCalling: toolRoundTrip ? "supported" : "unknown",
      },
    };
    const verification: ModelVerification = {
      status: error ? "failed" : "passed",
      checkedAt,
      error,
      checks: { streaming, toolRoundTrip },
    };
    return {
      ok: !error && toolRoundTrip,
      capabilities,
      error,
      profile,
      verification,
    };
  }

  async validateAndSave(ownerId: string, input: ModelProviderInput) {
    const result = await this.validate(input);
    if (
      !result.ok ||
      !result.capabilities.streaming ||
      !result.capabilities.toolCalling
    )
      throw Object.assign(new Error(result.error ?? "模型连接测试失败"), {
        statusCode: 422,
        details: result,
      });
    const now = new Date();
    const id = `custom_${randomUUID()}`;
    const provider: ModelProviderRecord = {
      id,
      ownerId,
      name: input.name,
      protocol: input.protocol,
      baseUrl: input.baseUrl,
      fullUrl: input.fullUrl,
      modelId: input.modelId,
      displayName: input.displayName?.trim() || input.modelId,
      enabled: input.enabled,
      status: input.enabled ? "available" : "disabled",
      capabilities: result.capabilities,
      verifiedAt: now,
      lastError: null,
      encryptedApiKey: encrypt(input.apiKey, this.secret),
      configuration: {
        adapter: input.adapter,
        profile: result.profile,
        verification: result.verification,
      },
    };
    const saved = await this.repo.insertModelProvider(provider);
    return { provider: this.toPublic(saved), test: result };
  }

  async models(
    ownerId: string,
    builtin: BuiltinModel[] = [],
  ): Promise<ModelOption[]> {
    const options: ModelOption[] = builtin.map((model) => ({
      providerId: model.providerId ?? "server",
      providerName: model.providerName ?? "服务端默认模型",
      modelId: model.id,
      displayName: model.displayName || model.id,
      adapter: model.adapter,
      profile: model.profile,
      source: "builtin" as const,
      status:
        model.hasApiKey === false
          ? ("auth_required" as const)
          : ("available" as const),
      capabilities: {
        ...DEFAULT_CAPABILITIES,
        streaming: model.profile?.features?.streaming === "supported",
        toolCalling: model.profile?.features?.toolCalling === "supported",
        longContext: (model.profile?.contextWindow ?? 0) >= 32_768,
        vision: model.profile?.features?.vision === "supported",
        reasoning: model.profile?.features?.reasoning === "supported",
        ...model.capabilities,
      },
      verifiedAt: null,
      selectable: model.hasApiKey !== false,
    }));
    for (const provider of await this.listProviders(ownerId)) {
      options.push({
        providerId: provider.id,
        providerName: provider.name,
        modelId: provider.modelId,
        displayName: provider.displayName,
        adapter: provider.adapter,
        profile: provider.profile,
        source: "custom",
        status: provider.enabled ? provider.status : "disabled",
        capabilities: provider.capabilities,
        verifiedAt: provider.verifiedAt,
        selectable:
          provider.enabled &&
          provider.status === "available" &&
          provider.capabilities.toolCalling,
      });
    }
    return options;
  }

  async assertSelectable(ownerId: string, selection?: ModelSelection) {
    if (
      !selection ||
      selection.mode === "auto" ||
      selection.source === "builtin"
    )
      return;
    const provider = await this.repo.getModelProvider(
      ownerId,
      selection.providerId,
    );
    if (
      !provider ||
      provider.modelId !== selection.modelId ||
      !provider.enabled ||
      provider.status !== "available" ||
      !provider.capabilities.toolCalling
    )
      throw Object.assign(new Error("所选自定义模型不可用"), {
        statusCode: 422,
      });
  }
}
