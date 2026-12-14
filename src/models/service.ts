import { randomUUID } from "node:crypto";
import { z } from "zod";
import { listPresets, normalizeConnection, resolveEndpoint, catalogModels } from "./catalog.js";
import { KeyCipher } from "./crypto.js";
import { ModelError, invalid } from "./errors.js";
import { createGuardedFetch, validateModelUrl } from "./network.js";
import { ModelRepository } from "./repository.js";
import type { NetworkDependencies } from "./runtime.js";
import {
  ConnectionDraftSchema, ModelSelectionSchema, OwnerId,
  type ConnectionDraft, type ParsedDraft, type PublicConnection, type ResolvedConnection,
  type SaveOptions, type StoredConnection, type TrialConfig,
} from "./types.js";
import { verifyConnection } from "./verification.js";

const DiscoveryInputSchema = ConnectionDraftSchema.omit({
  name: true, modelId: true, profile: true, enabled: true,
});
export type DiscoveryInput = z.input<typeof DiscoveryInputSchema>;
const CatalogItem = z.object({
  id: z.string().min(1).max(300), name: z.string().optional(),
  context_length: z.number().int().positive().optional(),
  max_output_tokens: z.number().int().positive().optional(),
  top_provider: z.object({ max_completion_tokens: z.number().int().positive().nullable().optional() }).optional(),
  pricing: z.record(z.string(), z.string()).optional(),
  supported_parameters: z.array(z.string()).optional(),
});
const Catalog = z.object({ data: z.array(z.unknown()).max(20_000) });

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) invalid("模型配置字段无效，请检查必填项、密钥和容量参数。");
  return result.data;
}
function publicConnection(record: StoredConnection): PublicConnection {
  const { encryptedKey: _key, ...connection } = record;
  return { ...connection, keyConfigured: true };
}

export class ModelService {
  private trialVerified?: Promise<void>;
  constructor(
    private readonly repo: ModelRepository,
    private readonly cipher: KeyCipher,
    private readonly options: { trial?: TrialConfig; network?: NetworkDependencies } = {},
  ) {}
  listPresets() { return listPresets(); }
  /** 展示已配置状态和真实共享额度，不调用模型、不消耗验证请求。 */
  async autoStatus(ownerId: string) {
    ownerId = parse(OwnerId, ownerId);
    const id = await this.repo.getDefault(ownerId);
    if (id) {
      const record = await this.repo.get(ownerId, id);
      return { source: "personal" as const, available: Boolean(record?.enabled && record.verifiedAt), modelId: record?.modelId,
        displayName: record?.profile.displayName || record?.name, message: record?.enabled && record.verifiedAt ? "使用账户默认模型。" : "默认连接不可用，请检查模型设置。" };
    }
    return this.trialStatus();
  }
  async trialStatus() {
    const config = this.options.trial;
    if (!config?.apiKey || !config.modelId) return { source: "none" as const, available: false, message: "平台体验未配置，请添加模型连接。" };
    const quota = await this.repo.trialStatus(config);
    return { source: "trial" as const, available: quota.remainingRequests > 0 && quota.remainingMinuteRequests > 0,
      modelId: config.modelId, displayName: config.modelId, ...quota,
      message: "平台共享免费额度；研究、自动标题及连接验证均计入请求。开始研究时仍检查模型可用性。" };
  }
  async listConnections(ownerId: string) {
    return (await this.repo.list(parse(OwnerId, ownerId))).map(publicConnection);
  }
  private async existing(ownerId: string, id: string): Promise<StoredConnection> {
    const record = await this.repo.get(ownerId, parse(OwnerId, id));
    if (!record) throw new ModelError("MODEL_NOT_FOUND", "模型连接不存在或不属于当前用户。");
    return record;
  }
  private async prepare(ownerId: string, input: ConnectionDraft, connectionId?: string) {
    ownerId = parse(OwnerId, ownerId);
    const draft = parse(ConnectionDraftSchema, input);
    const previous = connectionId ? await this.existing(ownerId, connectionId) : undefined;
    const id = previous?.id ?? randomUUID();
    const apiKey = draft.apiKey ?? (previous
      ? this.cipher.decrypt(previous.encryptedKey, ownerId, id) : undefined);
    if (!apiKey) throw new ModelError("MODEL_KEY_REQUIRED", "创建连接时必须填写 API Key。");
    return {
      previous,
      selected: { connection: normalizeConnection(ownerId, id, draft), apiKey, source: "personal" } satisfies ResolvedConnection,
    };
  }
  async testConnection(ownerId: string, draft: ConnectionDraft, connectionId?: string) {
    const { selected } = await this.prepare(ownerId, draft, connectionId);
    return verifyConnection(selected, this.options.network);
  }
  async saveConnection(ownerId: string, draft: ConnectionDraft, options: SaveOptions = {}) {
    if (options.connectionId && !options.expectedUpdatedAt) invalid("编辑连接必须提供读取时的 updatedAt。");
    if (!options.connectionId && options.expectedUpdatedAt) invalid("新连接不能提供旧版本时间。");
    const { previous, selected } = await this.prepare(ownerId, draft, options.connectionId);
    if (previous && options.expectedUpdatedAt !== previous.updatedAt) {
      throw new ModelError("MODEL_EDIT_CONFLICT", "模型配置已被修改，请重新读取后再保存。");
    }
    await verifyConnection(selected, this.options.network);
    const encrypted = this.cipher.encrypt(selected.apiKey, ownerId, selected.connection.id);
    return publicConnection(await this.repo.save(selected.connection, encrypted, options.expectedUpdatedAt));
  }
  async setConnectionEnabled(ownerId: string, connectionId: string, input: { enabled: boolean; expectedUpdatedAt: string }) {
    ownerId = parse(OwnerId, ownerId);
    const data = parse(z.strictObject({ enabled: z.boolean(), expectedUpdatedAt: z.string().min(1).max(100) }), input);
    const previous = await this.existing(ownerId, connectionId);
    if (data.expectedUpdatedAt !== previous.updatedAt) throw new ModelError("MODEL_EDIT_CONFLICT", "模型配置已被修改，请重新读取后再保存。");
    return publicConnection(await this.repo.setEnabled(ownerId, previous.id, data.enabled, data.expectedUpdatedAt));
  }
  async deleteConnection(ownerId: string, connectionId: string) {
    return this.repo.delete(parse(OwnerId, ownerId), parse(OwnerId, connectionId));
  }
  /** 迁移记录固定连接 UUID；验证后才保存，进程中断后再次导入不会创建第二个连接。 */
  async importConnection(ownerId: string, draft: ConnectionDraft, importId: string) {
    ownerId = parse(OwnerId, ownerId);
    importId = parse(OwnerId, importId);
    const previous = await this.repo.get(ownerId, importId);
    if (previous) return publicConnection(previous);
    const { selected } = await this.prepare(ownerId, draft);
    selected.connection.id = importId;
    await verifyConnection(selected, this.options.network);
    const encrypted = this.cipher.encrypt(selected.apiKey, ownerId, importId);
    return publicConnection(await this.repo.save(selected.connection, encrypted));
  }
  async setDefaultConnection(ownerId: string, connectionId: string | null) {
    return this.repo.setDefault(parse(OwnerId, ownerId), connectionId === null ? null : parse(OwnerId, connectionId));
  }
  async getDefaultConnection(ownerId: string) {
    return this.repo.getDefault(parse(OwnerId, ownerId));
  }
  async discoverModels(ownerId: string, input: DiscoveryInput, connectionId?: string) {
    ownerId = parse(OwnerId, ownerId);
    const draft = parse(DiscoveryInputSchema, input);
    const previous = connectionId ? await this.existing(ownerId, connectionId) : undefined;
    const apiKey = draft.apiKey ?? (previous ? this.cipher.decrypt(previous.encryptedKey, ownerId, previous.id) : undefined);
    if (!apiKey) throw new ModelError("MODEL_KEY_REQUIRED", "读取模型目录需要 API Key。");
    const endpoint = resolveEndpoint({ ...draft, name: "discovery", modelId: "discovery", enabled: true } as ParsedDraft);
    if (draft.fullUrl) return { models: [], message: "完整请求地址不用于模型发现，请手动填写模型 ID。" };
    const url = validateModelUrl(endpoint.baseUrl);
    const path = url.pathname.replace(/\/+$/, "");
    url.pathname = path + (endpoint.api === "anthropic-messages" && !path ? "/v1/models" : "/models");
    const headers: Record<string, string> = endpoint.api === "anthropic-messages"
      ? { "x-api-key": apiKey, "anthropic-version": "2023-06-01" }
      : { authorization: "Bearer " + apiKey };
    const response = await createGuardedFetch({ resolve: this.options.network?.resolve, send: this.options.network?.send })(url, { headers });
    if ([404, 405].includes(response.status)) {
      await response.body?.cancel();
      return { models: [], message: "该接口没有模型目录，请手动填写模型 ID。" };
    }
    if (!response.ok) throw new ModelError("MODEL_DISCOVERY_FAILED", "读取模型目录失败，请检查密钥与接口。");
    let catalog: z.infer<typeof Catalog>;
    try { catalog = Catalog.parse(await response.json()); } catch {
      throw new ModelError("MODEL_DISCOVERY_FAILED", "模型目录响应格式不受支持，请手动填写模型 ID。");
    }
    return { models: catalog.data.flatMap(item => {
      const parsed = CatalogItem.safeParse(item);
      if (!parsed.success) return [];
      const data = parsed.data;
      return [{
        id: data.id, name: data.name ?? data.id,
        profile: {
          contextWindow: data.context_length,
          maxTokens: data.max_output_tokens ?? data.top_provider?.max_completion_tokens ?? undefined,
          source: "provider" as const,
        },
      }];
    }) };
  }
  async resolveSelection(ownerId: string, input: unknown): Promise<ResolvedConnection> {
    ownerId = parse(OwnerId, ownerId);
    const selection = parse(ModelSelectionSchema, input);
    const id = selection.mode === "explicit" ? selection.connectionId : await this.repo.getDefault(ownerId);
    if (id) {
      const record = await this.existing(ownerId, id);
      if (!record.enabled || !record.verifiedAt) {
        throw new ModelError("MODEL_UNAVAILABLE", "所选模型不可用，请检查配置或更换默认模型。");
      }
      const { encryptedKey, verifiedAt: _verified, createdAt: _created, updatedAt: _updated, ...connection } = record;
      return { connection, apiKey: this.cipher.decrypt(encryptedKey, ownerId, id), source: "personal" };
    }
    return this.resolveTrial(ownerId);
  }
  /** Web 恢复已绑定的体验会话；仍执行原有价格、能力及额度检查。 */
  async resolveBoundTrial(ownerId: string, modelId: string): Promise<ResolvedConnection> {
    ownerId = parse(OwnerId, ownerId);
    if (this.options.trial?.modelId !== modelId) throw new ModelError("MODEL_BINDING_CHANGED", "原会话的平台体验模型已变更，请创建新的会话。");
    return this.resolveTrial(ownerId);
  }
  private async resolveTrial(ownerId: string): Promise<ResolvedConnection> {
    const config = this.options.trial;
    if (!config?.apiKey || !config.modelId) {
      throw new ModelError("TRIAL_NOT_CONFIGURED", "平台体验尚未配置，请添加个人模型。");
    }
    await this.repo.checkTrial(config);
    const fetch = createGuardedFetch({ resolve: this.options.network?.resolve, send: this.options.network?.send });
    const response = await fetch("https://openrouter.ai/api/v1/models", {
      headers: { authorization: "Bearer " + config.apiKey },
    });
    let entry: z.infer<typeof CatalogItem> | undefined;
    try {
      if (!response.ok) throw new Error();
      entry = Catalog.parse(await response.json()).data
        .map(value => CatalogItem.safeParse(value))
        .find(result => result.success && result.data.id === config.modelId)?.data;
    } catch {
      throw new ModelError("TRIAL_UNAVAILABLE", "无法确认平台模型当前的免费价格与能力。");
    }
    const prices = entry?.pricing;
    if (!entry || !prices || prices.prompt === undefined || prices.completion === undefined ||
        !Object.values(prices).every(value => value.trim() !== "" && Number(value) === 0) ||
        !entry.supported_parameters?.includes("tools")) {
      throw new ModelError("TRIAL_UNAVAILABLE", "平台模型存在收费项目、缺少价格信息或不支持工具。");
    }
    const known = catalogModels("openrouter").find(m => m.id === config.modelId);
    const contextWindow = entry.context_length ?? known?.contextWindow;
    const maxTokens = entry.top_provider?.max_completion_tokens ?? known?.maxTokens;
    if (!contextWindow || !maxTokens || maxTokens > contextWindow) {
      throw new ModelError("TRIAL_UNAVAILABLE", "平台模型缺少可靠容量信息。");
    }
    const selected: ResolvedConnection = {
      apiKey: config.apiKey, source: "trial",
      beforeRequest: () => this.repo.consumeTrial(ownerId, config),
      connection: {
        id: randomUUID(), ownerId, source: "builtin", name: entry.name ?? entry.id,
        providerId: "openrouter", modelId: entry.id, api: "openai-completions",
        baseUrl: "https://openrouter.ai/api/v1", fullUrl: false, enabled: true,
        profile: {
          contextWindow, maxTokens, reasoning: entry.supported_parameters.includes("reasoning"),
          input: ["text"], source: "provider", compat: known?.compat,
          pricing: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        },
      },
    };
    if (!this.trialVerified) {
      this.trialVerified = verifyConnection(selected, this.options.network).then(() => {});
      void this.trialVerified.catch(() => { this.trialVerified = undefined; });
    }
    await this.trialVerified;
    // Verification consumes requests too. Do not return an exhausted trial as available.
    await this.repo.checkTrial(config);
    return selected;
  }
}
