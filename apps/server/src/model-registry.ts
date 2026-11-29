import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from "node:crypto";
import type {
  ModelCapabilities,
  ModelOption,
  ModelProviderInput,
  ModelProviderProtocol,
  ModelProviderPublic,
} from "@consensus/contracts";
import type { Repository } from "./db/repository.js";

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
  capabilities?: Partial<ModelCapabilities>;
}

export interface ModelTestResult {
  ok: boolean;
  capabilities: ModelCapabilities;
  error: string | null;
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

function endpoint(
  baseUrl: string,
  protocol: ModelProviderProtocol,
  fullUrl = false,
) {
  if (fullUrl) return baseUrl;
  const normalized = baseUrl.replace(/\/+$/, "");
  const suffix =
    protocol === "anthropic_messages" ? "/messages" : "/chat/completions";
  return normalized.endsWith(suffix) ? normalized : normalized + suffix;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function safeError(error: unknown, secret: string) {
  return errorMessage(error).replaceAll(secret, "[REDACTED]").slice(0, 1000);
}

async function readStream(
  response: Response,
  onChunk: (chunk: string) => void,
) {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (line.startsWith("data:")) onChunk(line.slice(5).trim());
    }
  }
  if (buffer.startsWith("data:")) onChunk(buffer.slice(5).trim());
}

/**
 * Stores custom providers in app_settings while keeping API keys encrypted.
 * The registry never returns the encrypted or plaintext key to the browser.
 */
export class ModelRegistry {
  constructor(
    private readonly repo: Repository,
    private readonly secret: string,
  ) {
    if (secret.length < 32)
      throw new Error("模型密钥加密需要至少 32 个字符的服务密钥");
  }

  private async read(): Promise<RegistryPayload> {
    const value = await this.repo.getSetting<RegistryPayload>(SETTING_KEY);
    if (!value || !Array.isArray(value.providers)) return { providers: [] };
    return value;
  }

  private async write(value: RegistryPayload) {
    await this.repo.setSetting(SETTING_KEY, value);
  }

  async listProviders(): Promise<ModelProviderPublic[]> {
    const { providers } = await this.read();
    return providers.map(({ encryptedApiKey: _key, ...provider }) => ({
      ...provider,
      fullUrl: provider.fullUrl ?? false,
    }));
  }

  async getProvider(id: string) {
    const { providers } = await this.read();
    return providers.find((provider) => provider.id === id) ?? null;
  }

  async apiKey(id: string) {
    const provider = await this.getProvider(id);
    return provider ? decrypt(provider.encryptedApiKey, this.secret) : null;
  }

  async setEnabled(id: string, enabled: boolean) {
    const registry = await this.read();
    const provider = registry.providers.find((item) => item.id === id);
    if (!provider)
      throw Object.assign(new Error("自定义模型不存在"), { statusCode: 404 });
    provider.enabled = enabled;
    if (!enabled) provider.status = "disabled";
    else if (provider.verifiedAt) provider.status = "available";
    await this.write(registry);
    const { encryptedApiKey: _key, ...publicProvider } = provider;
    return publicProvider;
  }

  async update(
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
      >
    > & {
      apiKey?: string;
    },
  ) {
    const registry = await this.read();
    const provider = registry.providers.find((item) => item.id === id);
    if (!provider)
      throw Object.assign(new Error("自定义模型不存在"), { statusCode: 404 });
    const key = input.apiKey || decrypt(provider.encryptedApiKey, this.secret);
    const changed = Boolean(
      input.protocol ||
        input.baseUrl ||
        input.modelId ||
        input.displayName ||
        input.apiKey ||
        input.fullUrl !== undefined,
    );
    if (changed) {
      const result = await this.validate({
        protocol: input.protocol ?? provider.protocol,
        name: input.name ?? provider.name,
        baseUrl: input.baseUrl ?? provider.baseUrl,
        modelId: input.modelId ?? provider.modelId,
        displayName: input.displayName ?? provider.displayName,
        fullUrl: input.fullUrl ?? provider.fullUrl ?? false,
        apiKey: key,
        enabled: input.enabled ?? provider.enabled,
      });
      if (!result.ok)
        throw Object.assign(new Error(result.error ?? "模型连接测试失败"), {
          statusCode: 422,
          details: result,
        });
      provider.protocol = input.protocol ?? provider.protocol;
      provider.baseUrl = input.baseUrl ?? provider.baseUrl;
      provider.modelId = input.modelId ?? provider.modelId;
      provider.displayName = input.displayName?.trim() || provider.displayName;
      provider.fullUrl = input.fullUrl ?? provider.fullUrl ?? false;
      provider.capabilities = result.capabilities;
      provider.verifiedAt = new Date().toISOString();
      provider.status = input.enabled === false ? "disabled" : "available";
      provider.lastError = null;
      provider.encryptedApiKey = encrypt(key, this.secret);
    }
    if (input.name?.trim()) provider.name = input.name.trim();
    if (input.enabled !== undefined) {
      provider.enabled = input.enabled;
      provider.status = input.enabled
        ? provider.verifiedAt
          ? "available"
          : "verification_failed"
        : "disabled";
    }
    await this.write(registry);
    const { encryptedApiKey: _key, ...publicProvider } = provider;
    return publicProvider;
  }

  async retest(id: string) {
    const registry = await this.read();
    const provider = registry.providers.find((item) => item.id === id);
    if (!provider)
      throw Object.assign(new Error("自定义模型不存在"), { statusCode: 404 });
    const apiKey = decrypt(provider.encryptedApiKey, this.secret);
    const test = await this.validate({
      protocol: provider.protocol,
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
    if (test.ok) provider.verifiedAt = new Date().toISOString();
    provider.status = provider.enabled
      ? test.ok
        ? "available"
        : "verification_failed"
      : "disabled";
    await this.write(registry);
    const { encryptedApiKey: _key, ...publicProvider } = provider;
    return { provider: publicProvider, test };
  }

  async remove(id: string) {
    const registry = await this.read();
    const next = registry.providers.filter((provider) => provider.id !== id);
    if (next.length === registry.providers.length)
      throw Object.assign(new Error("自定义模型不存在"), { statusCode: 404 });
    await this.write({ providers: next });
  }

  async validate(input: ModelProviderInput): Promise<ModelTestResult> {
    const capabilities = { ...DEFAULT_CAPABILITIES };
    try {
      const url = endpoint(input.baseUrl, input.protocol, input.fullUrl);
      const headers: Record<string, string> = {
        authorization: `Bearer ${input.apiKey}`,
        accept: "text/event-stream, application/json",
        "content-type": "application/json",
      };
      if (input.protocol === "anthropic_messages") {
        headers["x-api-key"] = input.apiKey;
        headers["anthropic-version"] = "2023-06-01";
        delete headers.authorization;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20_000);
      try {
        const body =
          input.protocol === "anthropic_messages"
            ? {
                model: input.modelId,
                max_tokens: 8,
                stream: true,
                messages: [{ role: "user", content: "Reply with OK." }],
              }
            : {
                model: input.modelId,
                max_tokens: 8,
                stream: true,
                messages: [{ role: "user", content: "Reply with OK." }],
              };
        const response = await fetch(url, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        if (!response.ok) {
          const text = (await response.text()).slice(0, 500);
          throw new Error(`模型接口返回 HTTP ${response.status}: ${text}`);
        }
        let streamed = false;
        await readStream(response, (chunk) => {
          if (chunk && chunk !== "[DONE]") streamed = true;
        });
        capabilities.streaming =
          streamed ||
          response.headers.get("content-type")?.includes("event-stream") ===
            true;
      } finally {
        clearTimeout(timer);
      }
      const toolProbe =
        input.protocol === "anthropic_messages"
          ? {
              model: input.modelId,
              max_tokens: 16,
              stream: true,
              tools: [
                {
                  name: "probe_tool",
                  description:
                    "Capability probe. Do not perform external actions.",
                  input_schema: {
                    type: "object",
                    properties: {},
                    additionalProperties: false,
                  },
                },
              ],
              tool_choice: { type: "tool", name: "probe_tool" },
              messages: [
                {
                  role: "user",
                  content: "Call probe_tool with an empty object.",
                },
              ],
            }
          : {
              model: input.modelId,
              max_tokens: 16,
              stream: true,
              tools: [
                {
                  type: "function",
                  function: {
                    name: "probe_tool",
                    description:
                      "Capability probe. Do not perform external actions.",
                    parameters: {
                      type: "object",
                      properties: {},
                      additionalProperties: false,
                    },
                  },
                },
              ],
              tool_choice: {
                type: "function",
                function: { name: "probe_tool" },
              },
              messages: [
                {
                  role: "user",
                  content: "Call probe_tool with an empty object.",
                },
              ],
            };
      const toolController = new AbortController();
      const toolTimer = setTimeout(() => toolController.abort(), 20_000);
      try {
        const toolResponse = await fetch(url, {
          method: "POST",
          headers,
          body: JSON.stringify(toolProbe),
          signal: toolController.signal,
        });
        if (toolResponse.ok) {
          await readStream(toolResponse, (chunk) => {
            if (!chunk || chunk === "[DONE]") return;
            try {
              const parsed = JSON.parse(chunk) as Record<string, unknown>;
              const encoded = JSON.stringify(parsed);
              if (
                encoded.includes("tool_calls") ||
                encoded.includes("tool_use")
              )
                capabilities.toolCalling = true;
            } catch {
              // Ignore non-JSON SSE comments.
            }
          });
        }
      } finally {
        clearTimeout(toolTimer);
      }
      const contextController = new AbortController();
      const contextTimer = setTimeout(() => contextController.abort(), 20_000);
      try {
        const contextResponse = await fetch(url, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model: input.modelId,
            max_tokens: 8,
            messages: [
              { role: "user", content: `Context probe: ${"x".repeat(8192)}` },
            ],
          }),
          signal: contextController.signal,
        });
        capabilities.longContext = contextResponse.ok;
        if (contextResponse.body)
          await contextResponse.body.cancel().catch(() => undefined);
      } finally {
        clearTimeout(contextTimer);
      }
      return {
        ok:
          capabilities.streaming &&
          capabilities.toolCalling &&
          capabilities.longContext,
        capabilities,
        error: !capabilities.streaming
          ? "模型接口没有返回可读取的流式响应"
          : !capabilities.toolCalling
            ? "模型接口没有通过工具调用能力测试"
            : !capabilities.longContext
              ? "模型接口没有通过上下文能力测试"
              : null,
      };
    } catch (error) {
      return { ok: false, capabilities, error: safeError(error, input.apiKey) };
    }
  }

  async validateAndSave(input: ModelProviderInput) {
    const result = await this.validate(input);
    if (
      !result.ok ||
      !result.capabilities.streaming ||
      !result.capabilities.toolCalling ||
      !result.capabilities.longContext
    )
      throw Object.assign(new Error(result.error ?? "模型连接测试失败"), {
        statusCode: 422,
        details: result,
      });
    const now = new Date().toISOString();
    const id = `custom_${randomUUID()}`;
    const provider: StoredProvider = {
      id,
      name: input.name,
      protocol: input.protocol,
      baseUrl: input.baseUrl,
      fullUrl: input.fullUrl,
      modelId: input.modelId,
      displayName: input.displayName?.trim() || input.modelId,
      enabled: input.enabled,
      keyConfigured: true,
      status: "available",
      capabilities: result.capabilities,
      verifiedAt: now,
      lastError: null,
      encryptedApiKey: encrypt(input.apiKey, this.secret),
    };
    const registry = await this.read();
    registry.providers.push(provider);
    await this.write(registry);
    const { encryptedApiKey: _key, ...publicProvider } = provider;
    return { provider: publicProvider, test: result };
  }

  async models(builtin: BuiltinModel[] = []): Promise<ModelOption[]> {
    const options: ModelOption[] = builtin.map((model) => ({
      providerId: model.providerId ?? "codex",
      providerName: model.providerName ?? "Codex",
      modelId: model.id,
      displayName: model.displayName || model.id,
      source: "builtin" as const,
      status: "available" as const,
      capabilities: {
        streaming: true,
        toolCalling: true,
        longContext: true,
        vision: model.capabilities?.vision ?? false,
        reasoning: model.capabilities?.reasoning ?? true,
        ...model.capabilities,
      },
      verifiedAt: null,
      selectable: true,
    }));
    for (const provider of await this.listProviders()) {
      options.push({
        providerId: provider.id,
        providerName: provider.name,
        modelId: provider.modelId,
        displayName: provider.displayName,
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
}
