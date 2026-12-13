import { createDecipheriv, createHash } from "node:crypto";
import type { Pool } from "pg";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { ResearchToolLimitsSchema, ResearchToolSettingsInputSchema, type ResearchProvider, type ResearchToolSettings } from "@consensus/web-contracts";
import { KeyCipher, type EncryptedKey } from "../models/crypto.js";
import { parseResearchConfig, type ResearchConfig } from "../research/config.js";
import type { Identity } from "./app.js";
import type { RunOptions } from "./coordinator.js";
import { WebError } from "./errors.js";

const providers: ResearchProvider[] = ["tavily", "exa", "firecrawl"];
interface StoredSettings {
  version: 1; mode: ResearchToolSettings["mode"]; defaultSearch: ResearchToolSettings["defaultSearch"];
  providers: Record<ResearchProvider, { enabled: boolean; encryptedApiKey?: EncryptedKey }>;
  secUserAgent: string | null; limits: ResearchToolSettings["limits"]; migrationNotice?: string;
}
const defaults = (): StoredSettings => ({ version: 1, mode: "platform", defaultSearch: "tavily",
  providers: { tavily: { enabled: false }, exa: { enabled: false }, firecrawl: { enabled: false } }, secUserAgent: null,
  limits: { modelRequests: null, toolCalls: null, calculations: null, maxDurationMs: null } });

/** 账户配置沿用旧设置表单的语义；凭据仅在可信会话组装时解密。 */
export class ResearchToolService {
  constructor(readonly pool: Pool, readonly cipher: KeyCipher, readonly platform: ResearchConfig = {}) {}
  private async read(ownerId: string): Promise<StoredSettings> {
    return (await this.pool.query("SELECT settings FROM web_research_tool_settings WHERE owner_id=$1", [ownerId])).rows[0]?.settings ?? defaults();
  }
  private public(value: StoredSettings): ResearchToolSettings {
    return { mode: value.mode, defaultSearch: value.defaultSearch,
      providers: Object.fromEntries(providers.map(name => [name, { enabled: value.providers[name].enabled, keyConfigured: Boolean(value.providers[name].encryptedApiKey) }])) as ResearchToolSettings["providers"],
      secUserAgent: value.secUserAgent, limits: value.limits, migrationNotice: value.migrationNotice,
      platform: { search: this.platform.search?.provider ?? null, calculations: Boolean(this.platform.sandbox) } };
  }
  async get(ownerId: string) { return this.public(await this.read(ownerId)); }
  async save(ownerId: string, input: unknown) {
    const update = ResearchToolSettingsInputSchema.parse(input), client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(58219,hashtext($1))", [ownerId]);
      const value: StoredSettings = (await client.query("SELECT settings FROM web_research_tool_settings WHERE owner_id=$1", [ownerId])).rows[0]?.settings ?? defaults();
      for (const name of providers) {
        const change = update.providers?.[name];
        if (!change) continue;
        if (change.enabled !== undefined) value.providers[name].enabled = change.enabled;
        if (change.apiKey === null) delete value.providers[name].encryptedApiKey;
        else if (change.apiKey !== undefined) value.providers[name].encryptedApiKey = this.cipher.encrypt(change.apiKey, ownerId, `research-tool:${name}`);
      }
      if (update.mode !== undefined) value.mode = update.mode;
      if (update.defaultSearch !== undefined) value.defaultSearch = update.defaultSearch;
      if (update.secUserAgent !== undefined) value.secUserAgent = update.secUserAgent;
      value.limits = ResearchToolLimitsSchema.parse({ ...value.limits, ...update.limits });
      if (value.providers.firecrawl.enabled && !value.providers.firecrawl.encryptedApiKey) throw new WebError("TOOL_KEY_REQUIRED", "启用 firecrawl 前请填写密钥，或关闭该服务。");
      if (value.mode === "personal") {
        for (const name of providers) if (value.providers[name].enabled && !value.providers[name].encryptedApiKey) throw new WebError("TOOL_KEY_REQUIRED", `启用 ${name} 前请填写密钥，或关闭该服务。`);
        if ((value.providers.tavily.enabled || value.providers.exa.enabled) && !value.providers[value.defaultSearch].enabled) throw new WebError("DEFAULT_SEARCH_DISABLED", "请选择已启用的默认搜索服务。");
      }
      await client.query(`INSERT INTO web_research_tool_settings(owner_id,settings) VALUES($1,$2) ON CONFLICT(owner_id) DO UPDATE SET settings=EXCLUDED.settings,updated_at=now()`, [ownerId, value]);
      await client.query("COMMIT");
      return this.public(value);
    } catch (error) { await client.query("ROLLBACK").catch(() => {}); throw error; }
    finally { client.release(); }
  }
  async resolve(ownerId: string): Promise<ResearchConfig> {
    const value = await this.read(ownerId), config = structuredClone(this.platform);
    const key = (provider: ResearchProvider) => {
        const item = value.providers[provider];
        if (!item.enabled || !item.encryptedApiKey) return undefined;
        try { return this.cipher.decrypt(item.encryptedApiKey, ownerId, `research-tool:${provider}`); }
        catch { throw new WebError("TOOL_KEY_DECRYPT_FAILED", "研究工具密钥无法解密，请重新保存该账户的密钥。", 409); }
    };
    if (value.mode === "personal") {
      const available = (["tavily", "exa"] as const).flatMap(provider => { const apiKey = key(provider); return apiKey ? [{ provider, apiKey }] : []; });
      config.search = available.find(item => item.provider === value.defaultSearch);
      config.searchAlternatives = available.filter(item => item.provider !== value.defaultSearch);
    }
    config.reader = { ...config.reader, firecrawlApiKey: key("firecrawl"), secUserAgent: value.secUserAgent ?? config.reader?.secUserAgent };
    return parseResearchConfig(config);
  }
  async runOptions(ownerId: string, platform: RunOptions = {}): Promise<RunOptions> {
    const value = await this.read(ownerId), result: RunOptions = { limits: { ...platform.limits }, hardLimits: { ...platform.hardLimits } };
    for (const name of ["modelRequests", "toolCalls", "calculations", "maxDurationMs"] as const) {
      const selected = value.limits[name];
      if (selected === null) continue;
      result.hardLimits![name] = Math.min(selected, platform.hardLimits?.[name] ?? Infinity);
      result.limits![name] = Math.min(selected, platform.limits?.[name] ?? Infinity, result.hardLimits![name]!);
    }
    return result;
  }
  routes(api: FastifyInstance, identity: (request: FastifyRequest) => Identity) {
    api.get("/research-tools", request => this.get(identity(request).ownerId));
    api.put("/research-tools", request => this.save(identity(request).ownerId, request.body));
  }
  /** 旧表保留；成功解密后重新绑定账户加密，并且不覆盖用户已保存的新设置。 */
  async stageLegacy(secret?: string) {
    if (!secret || !(await this.pool.query("SELECT to_regclass('app_settings') AS relation")).rows[0].relation) return;
    const rows = (await this.pool.query(`SELECT s.key,s.value FROM app_settings s JOIN app_users u ON s.key='research-tools:v1:'||u.id::text
      LEFT JOIN web_research_tool_settings t ON t.owner_id=u.id WHERE t.owner_id IS NULL`)).rows;
    const legacyKey = createHash("sha256").update(secret).update("\0research-tools:v1").digest();
    for (const row of rows) {
      const owner = z.uuid().parse(String(row.key).slice("research-tools:v1:".length)), value = defaults();
      const legacy = z.object({ providers: z.record(z.string(), z.object({ enabled: z.boolean(), encryptedApiKey: z.string().optional() })),
        secUserAgent: z.string().nullable().optional(), limits: z.object({ maxToolCalls: z.number().optional(), maxDurationMs: z.number().optional() }).optional() }).safeParse(row.value);
      if (!legacy.success) continue;
      let failed = false;
      for (const name of providers) {
        const item = legacy.data.providers[name]; if (!item) continue;
        value.providers[name].enabled = item.enabled;
        if (item.encryptedApiKey) {
          try {
            const [iv, tag, data] = item.encryptedApiKey.split(".").map(part => Buffer.from(part, "base64url"));
            if (!iv || !tag || !data) throw new Error();
            const decipher = createDecipheriv("aes-256-gcm", legacyKey, iv);
            decipher.setAAD(Buffer.from(`${owner}:${name}`)); decipher.setAuthTag(tag);
            const plain = Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
            value.providers[name].encryptedApiKey = this.cipher.encrypt(plain, owner, `research-tool:${name}`);
          } catch { failed = true; break; }
        }
      }
      if (failed) continue;
      const enabled = (["tavily", "exa"] as const).filter(name => value.providers[name].enabled && value.providers[name].encryptedApiKey);
      if (enabled.length) { value.mode = "personal"; value.defaultSearch = enabled[0]!; }
      // 旧账号常有启用但尚未配置的搜索项，不能把它当作有效凭据。
      for (const name of providers) if (!value.providers[name].encryptedApiKey) value.providers[name].enabled = false;
      const sec = ResearchToolSettingsInputSchema.shape.secUserAgent.safeParse(legacy.data.secUserAgent);
      value.secUserAgent = sec.success ? sec.data ?? null : null;
      const limits = ResearchToolLimitsSchema.safeParse({ ...value.limits, toolCalls: legacy.data.limits?.maxToolCalls ?? null, maxDurationMs: legacy.data.limits?.maxDurationMs ?? null });
      if (limits.success) value.limits = limits.data;
      value.migrationNotice = "已迁移原有工具密钥、请求标识、工具次数和时限。当前执行额度按模型请求、工具调用和计算次数计数，请检查额度设置。";
      await this.pool.query("INSERT INTO web_research_tool_settings(owner_id,settings) VALUES($1,$2) ON CONFLICT(owner_id) DO NOTHING", [owner, value]);
    }
  }
}
