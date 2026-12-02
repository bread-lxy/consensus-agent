import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import { z } from "zod";
import type { Repository } from "./db/repository.js";

export const ExecutionLimits = z.object({
  maxTokens: z.number().int().min(1000).max(50000000).default(500000),
  maxToolCalls: z.number().int().min(1).max(2000).default(150),
  maxDurationMs: z.number().int().min(60000).max(86400000).default(3600000),
  subagentConcurrency: z.number().int().min(1).max(3).default(3),
});
export type ExecutionLimits = z.infer<typeof ExecutionLimits>;
const providerUpdate = z
  .object({
    enabled: z.boolean().optional(),
    apiKey: z.string().trim().min(1).max(4096).nullable().optional(),
  })
  .strict();
export const ToolSettingsInput = z
  .object({
    providers: z
      .object({
        tavily: providerUpdate.optional(),
        exa: providerUpdate.optional(),
        firecrawl: providerUpdate.optional(),
      })
      .strict()
      .optional(),
    secUserAgent: z.string().trim().min(8).max(250).nullable().optional(),
    doclingEnabled: z.boolean().optional(),
    limits: ExecutionLimits.partial().strict().optional(),
  })
  .strict();
export type ToolSettingsInput = z.input<typeof ToolSettingsInput>;
export type ResearchProviderName = "tavily" | "exa" | "firecrawl";
const names: ResearchProviderName[] = ["tavily", "exa", "firecrawl"];
export interface ResearchCredentials {
  providers: Record<
    ResearchProviderName,
    { enabled: boolean; apiKey?: string }
  >;
  secUserAgent: string | null;
  doclingEnabled: boolean;
  limits: ExecutionLimits;
}
export interface PublicToolSettings {
  providers: Record<
    ResearchProviderName,
    { enabled: boolean; keyConfigured: boolean }
  >;
  secUserAgent: string | null;
  doclingEnabled: boolean;
  limits: ExecutionLimits;
}
interface StoredSettings {
  version: 1;
  providers: Record<
    ResearchProviderName,
    { enabled: boolean; encryptedApiKey?: string }
  >;
  secUserAgent: string | null;
  doclingEnabled: boolean;
  limits: ExecutionLimits;
}
function defaults(): StoredSettings {
  return {
    version: 1,
    providers: {
      tavily: { enabled: true },
      exa: { enabled: false },
      firecrawl: { enabled: false },
    },
    secUserAgent: null,
    doclingEnabled: false,
    limits: ExecutionLimits.parse({}),
  };
}

/** Account identity is authenticated by the API; keys never enter public DTOs. */
export class ToolSettings {
  private readonly key: Buffer;
  constructor(
    private readonly repo: Pick<
      Repository,
      "getSetting" | "setSetting" | "withLock"
    >,
    secret: string,
  ) {
    if (secret.length < 32)
      throw new Error("工具密钥加密需要至少 32 个字符的服务密钥");
    this.key = createHash("sha256")
      .update(secret)
      .update("\0research-tools:v1")
      .digest();
  }
  private settingKey(ownerId: string) {
    z.string().uuid().parse(ownerId);
    return `research-tools:v1:${ownerId}`;
  }
  private async read(ownerId: string): Promise<StoredSettings> {
    return (
      (await this.repo.getSetting<StoredSettings>(this.settingKey(ownerId))) ??
      defaults()
    );
  }
  private encrypt(value: string, ownerId: string, provider: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(`${ownerId}:${provider}`));
    const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return [iv, cipher.getAuthTag(), data]
      .map((part) => part.toString("base64url"))
      .join(".");
  }
  private decrypt(value: string, ownerId: string, provider: string) {
    try {
      const [iv, tag, data] = value
        .split(".")
        .map((part) => Buffer.from(part, "base64url"));
      if (!iv || !tag || !data) throw new Error();
      const cipher = createDecipheriv("aes-256-gcm", this.key, iv);
      cipher.setAAD(Buffer.from(`${ownerId}:${provider}`));
      cipher.setAuthTag(tag);
      return Buffer.concat([cipher.update(data), cipher.final()]).toString(
        "utf8",
      );
    } catch {
      throw new Error("研究工具密钥无法解密，请重新配置该账户的工具密钥");
    }
  }
  private public(value: StoredSettings): PublicToolSettings {
    return {
      providers: Object.fromEntries(
        names.map((name) => [
          name,
          {
            enabled: value.providers[name].enabled,
            keyConfigured: Boolean(value.providers[name].encryptedApiKey),
          },
        ]),
      ) as PublicToolSettings["providers"],
      secUserAgent: value.secUserAgent,
      doclingEnabled: value.doclingEnabled,
      limits: value.limits,
    };
  }
  async get(ownerId: string) {
    return this.public(await this.read(ownerId));
  }
  async save(ownerId: string, input: unknown) {
    const update = ToolSettingsInput.parse(input);
    return this.repo.withLock(this.settingKey(ownerId), async () => {
      const value = await this.read(ownerId);
      for (const name of names) {
        const change = update.providers?.[name];
        if (!change) continue;
        if (change.enabled !== undefined)
          value.providers[name].enabled = change.enabled;
        if (change.apiKey === null)
          delete value.providers[name].encryptedApiKey;
        else if (change.apiKey !== undefined)
          value.providers[name].encryptedApiKey = this.encrypt(
            change.apiKey,
            ownerId,
            name,
          );
      }
      if (update.secUserAgent !== undefined)
        value.secUserAgent = update.secUserAgent;
      if (update.doclingEnabled !== undefined)
        value.doclingEnabled = update.doclingEnabled;
      value.limits = ExecutionLimits.parse({
        ...value.limits,
        ...update.limits,
      });
      await this.repo.setSetting(this.settingKey(ownerId), value);
      return this.public(value);
    });
  }
  async connection(ownerId: string): Promise<ResearchCredentials> {
    const value = await this.read(ownerId);
    return {
      ...this.public(value),
      providers: Object.fromEntries(
        names.map((name) => [
          name,
          {
            enabled: value.providers[name].enabled,
            ...(value.providers[name].encryptedApiKey
              ? {
                  apiKey: this.decrypt(
                    value.providers[name].encryptedApiKey!,
                    ownerId,
                    name,
                  ),
                }
              : {}),
          },
        ]),
      ) as ResearchCredentials["providers"],
    };
  }
}
