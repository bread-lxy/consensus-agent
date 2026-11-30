import { createHash } from "node:crypto";
import type { ModelProfile } from "@consensus/contracts";
import { z } from "zod";
import type { Repository } from "./db/repository.js";
import { ModelAccessError } from "./model-errors.js";
import type { ModelRegistry } from "./model-registry.js";
import { createModelFetch } from "./runtime/model-network.js";
import { TrialBudget } from "./trial-budget.js";

const FreeModel = z.object({
  id: z.string(),
  context_length: z.number().optional(),
  top_provider: z
    .object({ max_completion_tokens: z.number().nullable().optional() })
    .optional(),
  pricing: z.record(z.string()),
  supported_parameters: z.array(z.string()),
});
const VerifiedTrial = z.object({
  fingerprint: z.string(),
  verifiedAt: z.string(),
  profile: z.record(z.unknown()),
});

export class TrialProvider {
  readonly budget: TrialBudget;
  private ready = false;
  private message =
    "平台免费体验尚未配置，请添加自己的 API 模型或查看真实研究示例。";
  private profile: ModelProfile | undefined;
  private checking?: Promise<void>;
  private lastChecked = 0;

  constructor(
    private readonly repo: Repository,
    private readonly registry: ModelRegistry,
    private readonly options: {
      apiKey?: string;
      model: string;
      dailyRequests: number;
      dailyTasks: number;
    },
  ) {
    this.budget = new TrialBudget(
      repo,
      options.dailyRequests,
      options.dailyTasks,
    );
  }

  async refresh() {
    if (!this.options.apiKey) return;
    if (this.checking) return this.checking;
    if (Date.now() - this.lastChecked < 15 * 60000) return;
    this.checking = this.check().finally(() => {
      this.checking = undefined;
      this.lastChecked = Date.now();
    });
    return this.checking;
  }

  private async check() {
    const apiKey = this.options.apiKey!;
    const id = this.options.model;
    try {
      if (!id.endsWith(":free") || id.includes(":online"))
        throw new Error("平台体验必须指定经过验证的免费模型 ID。");
      const request = createModelFetch();
      const headers = { Authorization: `Bearer ${apiKey}` };
      const [modelsResponse, keyResponse] = await Promise.all([
        request("https://openrouter.ai/api/v1/models", {
          signal: AbortSignal.timeout(15000),
        }),
        request("https://openrouter.ai/api/v1/key", {
          headers,
          signal: AbortSignal.timeout(15000),
        }),
      ]);
      if (!modelsResponse.ok || !keyResponse.ok)
        throw new Error("平台免费模型目录或额度信息暂时不可读取。");
      const catalog = z
        .object({ data: z.array(z.unknown()) })
        .parse(await modelsResponse.json());
      const model = catalog.data
        .map((item) => FreeModel.safeParse(item))
        .find((item) => item.success && item.data.id === id);
      if (!model?.success || !model.data.supported_parameters.includes("tools"))
        throw new Error("平台配置的免费模型当前不可用或不支持研究工具。");
      const pricing = model.data.pricing;
      if (
        !["prompt", "completion"].every(
          (key) => pricing[key] !== undefined && Number(pricing[key]) === 0,
        ) ||
        Object.values(pricing).some((price) => Number(price) > 0)
      )
        throw new Error("平台模型存在非零计费项目，免费体验未启用。");
      const key = z
        .object({
          data: z.object({
            free_model_daily_requests: z
              .object({ remaining: z.number() })
              .optional(),
          }),
        })
        .parse(await keyResponse.json());
      if (key.data.free_model_daily_requests)
        await this.budget.syncRemaining(
          key.data.free_model_daily_requests.remaining,
        );
      this.profile = {
        contextWindow: model.data.context_length ?? null,
        maxOutputTokens: model.data.top_provider?.max_completion_tokens ?? null,
        source: "provider",
        sourceUrl: "https://openrouter.ai/api/v1/models",
        observedAt: new Date().toISOString(),
        features: {
          toolCalling: "supported",
          reasoning: model.data.supported_parameters.some(
            (parameter) =>
              parameter === "reasoning" || parameter === "reasoning_effort",
          )
            ? "supported"
            : "unknown",
        },
      };
      const fingerprint = createHash("sha256")
        .update(id)
        .update("\0")
        .update(apiKey)
        .digest("hex");
      const cached = VerifiedTrial.safeParse(
        await this.repo.getSetting("platform-trial:verified:v1"),
      );
      if (
        !cached.success ||
        cached.data.fingerprint !== fingerprint ||
        Date.now() - Date.parse(cached.data.verifiedAt) > 7 * 86400000
      ) {
        const result = await this.registry.validate(
          {
            adapter: "openrouter",
            protocol: "openai_compatible",
            name: "平台免费体验",
            baseUrl: "https://openrouter.ai/api/v1",
            fullUrl: false,
            modelId: id,
            apiKey,
            enabled: true,
            profile: this.profile,
          },
          {
            beforeRequest: () => this.budget.consume("trial-verification"),
            freeOnly: true,
          },
        );
        if (!result.ok)
          throw new Error(result.error ?? "免费模型未通过工具往返测试。");
        this.profile = result.profile;
        await this.repo.setSetting("platform-trial:verified:v1", {
          fingerprint,
          verifiedAt: new Date().toISOString(),
          profile: this.profile,
        });
      }
      this.ready = true;
      this.message =
        "平台免费体验使用完整研究与核查流程。经 OpenRouter 调用模型，仅用于公开资料；提供方可能保留输入用于改进模型。";
    } catch (error) {
      this.ready = false;
      this.message = (
        error instanceof Error ? error.message : "平台免费体验暂不可用"
      )
        .replaceAll(apiKey, "[REDACTED]")
        .slice(0, 600);
    } finally {
      await this.budget.release("trial-verification");
    }
  }

  async status(ownerId?: string) {
    const quota = await this.budget.status(ownerId);
    const available =
      this.ready && quota.remainingRequests > 0 && quota.remainingTasks > 0;
    return {
      available,
      providerId: "platform-trial",
      modelId: this.options.model,
      displayName: this.options.model,
      source: "trial" as const,
      message: !this.ready
        ? this.message
        : !available
          ? "今日免费体验额度已用完。可以使用自己的 API 模型，或等待额度恢复。"
          : this.message,
      ...quota,
    };
  }

  async connection(ownerId: string, taskId: string) {
    if (!this.ready)
      throw new ModelAccessError(
        this.message,
        "TRIAL_UNAVAILABLE",
        422,
        this.options.apiKey
          ? new Date(
              Math.max(this.lastChecked + 15 * 60000, Date.now() + 30000),
            ).toISOString()
          : undefined,
      );
    await this.budget.admit(ownerId, taskId);
    return {
      protocol: "openai_compatible" as const,
      adapter: "openrouter" as const,
      baseUrl: "https://openrouter.ai/api/v1",
      apiKey: this.options.apiKey!,
      providerId: "platform-trial",
      model: this.options.model,
      profile: this.profile,
      freeOnly: true,
      beforeRequest: () => this.budget.consume(taskId),
    };
  }
}
