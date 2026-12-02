import { createHash, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type {
  Assessment,
  ConversationState,
  ModelSelection,
  ResearchTask,
  RuntimeStatus,
  StrategyVersion,
  WorkRunFailure,
  WorkRunKind,
} from "@consensus/contracts";
import { type Job, PgBoss } from "pg-boss";
import type { CodexConnectorBroker } from "./codex-connector/broker.js";
import { ConversationService } from "./conversation.js";
import type { Repository } from "./db/repository.js";
import { DomainError, ResearchService } from "./domain/index.js";
import { modelConfigurationHash } from "./evolution/models.js";
import type { EvolutionRepository } from "./evolution/repository.js";
import type { EvolutionWorker } from "./evolution/worker.js";
import type { ModelAccess } from "./model-access.js";
import { modelAccessError, modelErrorDetails } from "./model-errors.js";
import type { BuiltinModel, ModelRegistry } from "./model-registry.js";
import { conversationPrompt, researchPrompt } from "./prompts.js";
import { RepositoryCheckpointStore } from "./runtime/checkpoints.js";
import type { ResearchLoop } from "./runtime/external.js";
import {
  AiSdkRuntime,
  type ProviderRuntimeOptions,
  type ResearchRuntime,
  type RuntimeEvent,
  type TurnResult,
} from "./runtime/index.js";
import { observeNativeSearch } from "./runtime/native-search.js";
import type { ToolSettings } from "./tool-settings.js";
import { taskToken } from "./tools.js";

export interface EngineOptions {
  databaseUrl: string;
  dataDir: string;
  /** Legacy test fixture field; production never reads or requires it. */
  executable?: string;
  codexConnector?: CodexConnectorBroker;
  publicOrigin?: string;
  origin: string;
  secret: string;
  model?: string;
  concurrency: number;
  modelRegistry?: ModelRegistry;
  modelAccess?: ModelAccess;
  toolSettings?: ToolSettings;
  defaultProvider?: Omit<
    ProviderRuntimeOptions,
    "model" | "mcp" | "onEvent"
  > & {
    models: BuiltinModel[];
  };
}
interface ResearchJob {
  taskId: string;
  message?: string;
}
interface ActiveResearch {
  controller: AbortController;
  runtime: ResearchRuntime;
  jobId: string;
  budget?: { maxToolCalls: number; maxTokens: number; maxRevisions: number };
  toolCalls: number;
  tokens: Map<string, number>;
  modelUsage: Record<string, ModelUsage>;
  nextPass: number;
  accumulatedMs: number;
  startedAt: number;
  turnController?: AbortController;
  priorityInterrupt: boolean;
  waitingForUser: boolean;
  wakeRequested: boolean;
  runId?: string;
  review?: boolean;
  currentOperationId?: string;
  currentOperationLabel?: string;
  lastOperationDetails?: Record<string, unknown>;
  lastRuntimeError?: { method: string; details: unknown };
  lastSuccessfulOperation?: string;
  noProgress?: boolean;
  failure?: WorkRunFailure;
}
interface ConversationExecution {
  phase: "research" | "review" | "complete";
  correction: number;
  repairPrompt?: string;
  finalStatus?: "completed" | "completed_with_gaps" | "failed";
  preparation?: { inputHash: string; correctionRequested: boolean };
}
interface ModelUsage {
  totalTokens: number;
  inputTokens?: number;
  outputTokens?: number;
  modelRequests?: number;
  modelSteps?: number;
  costUsd?: number;
  costReportedSteps?: number;
}
interface ExecutionUsage {
  modelUsage?: Record<string, ModelUsage>;
  elapsedMs?: number;
  toolCalls: number;
  tokens: Record<string, number>;
  nextPass: number;
}
function executionBudgetError(
  budget: NonNullable<ActiveResearch["budget"]>,
  usage: { toolCalls: number; tokens: number; nextPass: number },
  resuming = false,
) {
  const reached = (used: number, limit: number) =>
    resuming ? used >= limit : used > limit;
  const triggers: Array<"tokens" | "toolCalls" | "researchPasses"> = [];
  if (reached(usage.tokens, budget.maxTokens)) triggers.push("tokens");
  if (reached(usage.toolCalls, budget.maxToolCalls)) triggers.push("toolCalls");
  if (resuming && usage.nextPass > budget.maxRevisions)
    triggers.push("researchPasses");
  if (!triggers.length) return;
  const labels = {
    tokens: "令牌用量",
    toolCalls: "工具调用次数",
    researchPasses: "研究轮次",
  };
  const count = (value: number) => value.toLocaleString("en-US");
  const passSummary = triggers.includes("researchPasses")
    ? `；研究轮次 ${count(usage.nextPass)} / ${count(budget.maxRevisions + 1)} 轮`
    : "";
  const message = `研究预算已达到上限（${triggers.map((key) => labels[key]).join("、")}）：令牌累计 ${count(usage.tokens)} / ${count(budget.maxTokens)} tokens；工具调用 ${count(usage.toolCalls)} / ${count(budget.maxToolCalls)} 次${passSummary}。${resuming ? "恢复执行不能重置预算。" : "已保存研究进度。"}`;
  return Object.assign(new Error(message), {
    code: "RESEARCH_BUDGET_EXCEEDED",
    details: {
      triggers,
      usage: {
        tokens: usage.tokens,
        toolCalls: usage.toolCalls,
        researchPasses: usage.nextPass,
      },
      limits: {
        tokens: budget.maxTokens,
        toolCalls: budget.maxToolCalls,
        researchPasses: budget.maxRevisions + 1,
      },
      resuming,
    },
  });
}
/** A missing preregistration cannot be repaired after seeing results; evidence defects still can. */
function needsResearchRepair(
  programmatic: Assessment,
  independent?: Assessment,
): boolean {
  if (!independent) return true;
  const irreversible = new Set([
    "TASK_CRITERIA_NOT_FROZEN",
    "LATE_CRITERIA_FREEZE",
  ]);
  if (
    ![programmatic, independent].some((assessment) =>
      assessment.findings.some((finding) => irreversible.has(finding.code)),
    )
  )
    return true;
  if (
    [programmatic, independent].some((assessment) =>
      assessment.findings.some(
        (finding) =>
          finding.severity === "error" && !irreversible.has(finding.code),
      ),
    )
  )
    return true;
  if (
    programmatic.dimensions.some(
      (dimension) =>
        dimension.score < 3 && dimension.key !== "report_grounding",
    )
  )
    return true;
  return independent.dimensions.some((dimension) => dimension.score < 3);
}
const queueName = "research";
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
function runtimeReason(value: unknown): string | undefined {
  const details = record(value);
  const direct = [details.message, details.reason]
    .map((item) => (typeof item === "string" ? item : undefined))
    .find(Boolean);
  if (direct) return direct;
  const nested = record(details.error);
  return typeof nested.message === "string" ? nested.message : undefined;
}

const MAX_EVENT_VALUE_LENGTH = 16_384;
const sensitiveKey =
  /(authorization|bearer|cookie|password|secret|token|api[-_]?key)/i;
function boundedValue(value: unknown): unknown {
  if (value === undefined || value === null) return value;
  if (typeof value === "string") {
    return value.length > MAX_EVENT_VALUE_LENGTH
      ? { value: value.slice(0, MAX_EVENT_VALUE_LENGTH), truncated: true }
      : value;
  }
  if (Array.isArray(value))
    return value.slice(0, 200).map((item) => boundedValue(item));
  if (typeof value === "object") {
    const source = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(source).map(([key, item]) => [
        key,
        sensitiveKey.test(key) ? "[REDACTED]" : boundedValue(item),
      ]),
    );
  }
  return value;
}
function timestampFromMs(value: unknown): string | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? new Date(value).toISOString()
    : undefined;
}
function operationFields(item: Record<string, unknown>, status?: string) {
  const fields: Record<string, unknown> = {
    operationId: typeof item.id === "string" ? item.id : undefined,
    name: item.type,
    itemId: item.id,
    status,
    ...(timestampFromMs(item.startedAtMs)
      ? { startedAt: timestampFromMs(item.startedAtMs) }
      : {}),
    ...(timestampFromMs(item.completedAtMs)
      ? { endedAt: timestampFromMs(item.completedAtMs) }
      : {}),
  };
  if (typeof item.durationMs === "number") fields.durationMs = item.durationMs;
  if (typeof item.tool === "string") fields.tool = item.tool;
  if (typeof item.server === "string") fields.server = item.server;
  if (typeof item.query === "string") fields.query = boundedValue(item.query);
  if (typeof item.action === "string")
    fields.action = boundedValue(item.action);
  if (typeof item.command === "string")
    fields.command = boundedValue(item.command);
  if (typeof item.cwd === "string") fields.cwd = boundedValue(item.cwd);
  if (typeof item.exitCode === "number" || item.exitCode === null)
    fields.exitCode = item.exitCode;
  if (item.arguments !== undefined) fields.input = boundedValue(item.arguments);
  if (item.result !== undefined) fields.output = boundedValue(item.result);
  if (item.aggregatedOutput !== undefined)
    fields.output = boundedValue(item.aggregatedOutput);
  if (item.error !== undefined) fields.error = boundedValue(item.error);
  return Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  );
}
function failureCode(error: unknown): string {
  const code = record(error).code;
  if (typeof code === "string" && code) return code;
  const statusCode = modelErrorDetails(error).statusCode;
  if (statusCode === 429) return "MODEL_RATE_LIMIT";
  if (statusCode && statusCode >= 500) return "MODEL_PROVIDER_ERROR";
  if (statusCode && statusCode >= 400) return "MODEL_REQUEST_ERROR";
  const message = messageOf(error);
  if (/timeout|timed out|no progress/i.test(message)) return "TIMEOUT";
  if (/abort|interrupt|cancel/i.test(message)) return "INTERRUPTED";
  if (/connect|socket|transport|network|\bstream(?:ing)?\b/i.test(message))
    return "CONNECTION_ERROR";
  return "EXECUTION_ERROR";
}
function retryableFailure(error: unknown): boolean {
  if (
    ["MODEL_SWITCH_PENDING_OPERATION", "INTERACTION_OUTPUT_MISSING"].includes(
      failureCode(error),
    )
  )
    return true;
  const details = modelErrorDetails(error);
  if (details.retryable !== undefined) return details.retryable;
  if (details.statusCode !== undefined)
    return (
      [408, 409, 429].includes(details.statusCode) || details.statusCode >= 500
    );
  return /timeout|timed out|no progress|abort|interrupt|cancel|connect|socket|transport|network|\bstream(?:ing)?\b|rate.?limit|capacity|provider/i.test(
    messageOf(error),
  );
}

export class ResearchEngine {
  private evolution?: { store: EvolutionRepository; worker: EvolutionWorker };
  attachEvolution(store: EvolutionRepository, worker: EvolutionWorker) {
    this.evolution = { store, worker };
  }
  private async evolutionRun(taskId: string) {
    if (!this.evolution) return null;
    const mapping = await this.repo.getSetting<{
      ownerId: string;
      runId: string;
    }>("evolution-task:" + taskId);
    if (!mapping) return null;
    const run = await this.evolution.store.getRun(
      mapping.ownerId,
      mapping.runId,
    );
    if (!run) throw new Error("演化实验不存在");
    return run;
  }
  private async admitEvolution(
    taskId: string,
    kind: "model" | "tool",
    operationId: string,
  ) {
    const run = await this.evolutionRun(taskId);
    if (!run) return;
    if (!["running", "queued"].includes(run.status))
      throw new Error("演化实验已暂停或终止");
    if (run.usage.elapsedMs >= run.budget.maxWallTimeMinutes * 60000)
      throw new Error("演化实验已达到累计执行时间上限");
    await this.evolution!.store.consumeUsage(
      run.ownerId,
      run.id,
      taskId + ":" + kind + ":" + operationId,
      kind === "model" ? { modelRequests: 1 } : { toolCalls: 1 },
    );
  }
  async pauseEvolutionTask(taskId: string) {
    this.active
      .get(taskId)
      ?.controller.abort(new Error("Evolution experiment paused"));
    const jobs = await this.boss.findJobs<ResearchJob>(queueName, {
      key: taskId,
    });
    const pending = jobs
      .filter((job) => ["created", "retry", "active"].includes(job.state))
      .map((job) => job.id);
    if (pending.length) await this.boss.cancel(queueName, pending);
    await this.repo.updateTask(taskId, {
      status: "interrupted",
      phase: "演化实验已暂停，进度保留",
    });
  }

  private readonly boss: PgBoss;
  private readonly domain: ResearchService;
  private readonly conversation: ConversationService;
  private readonly active = new Map<string, ActiveResearch>();
  private control: AiSdkRuntime | undefined;
  private stopping = false;
  private providerRecovery?: NodeJS.Timeout;
  private recoveringProviders = false;
  private readonly eventTails = new Map<string, Promise<void>>();
  private readonly budgetTails = new Map<string, Promise<void>>();
  onTaskFinished?: (taskId: string) => Promise<void>;

  constructor(
    private readonly repo: Repository,
    private readonly options: EngineOptions,
  ) {
    this.domain = new ResearchService(repo);
    this.conversation = new ConversationService(repo);
    this.boss = new PgBoss({ connectionString: options.databaseUrl });
    this.boss.on("error", (error) =>
      console.error("Research queue:", error.message),
    );
  }
  private queueReady = false;
  isReady() {
    return this.queueReady && !this.stopping;
  }
  async start() {
    await this.boss.start();
    await this.boss.createQueue(queueName, {
      heartbeatSeconds: 60,
      expireInSeconds: 21600,
      retryLimit: 3,
      retryDelay: 10,
      retryBackoff: true,
    });
    for (const task of await this.repo.listTasks())
      await this.conversation.refreshLegacyPreparation(task.id);
    await this.boss.work<ResearchJob>(
      queueName,
      {
        localConcurrency: this.options.concurrency,
        groupConcurrency: 1,
        batchSize: 1,
      },
      async (jobs) => {
        for (const job of jobs) await this.execute(job);
      },
    );
    // Recover the small task/queue insertion window. Existing jobs are found by task group.
    for (const task of await this.repo.listTasks()) {
      if (
        task.status === "waiting_provider" &&
        task.providerRetryAt &&
        Date.parse(task.providerRetryAt) > Date.now()
      )
        continue;
      // Render may stop a free instance after idle time. A task that was
      // running when the process disappeared must return to the durable queue
      // when the service starts again.
      if (
        ["queued", "running", "interrupted", "waiting_provider"].includes(
          task.status,
        )
      ) {
        const jobs = await this.boss.findJobs<ResearchJob>(queueName, {
          key: task.id,
        });
        if (
          !jobs.some((job) =>
            ["created", "retry", "active"].includes(job.state),
          )
        )
          await this.enqueue(task.id);
      }
    }
    this.queueReady = true;
    if (this.options.modelAccess) {
      this.providerRecovery = setInterval(() => {
        void this.recoverProviders().catch((error: unknown) =>
          console.error("Model recovery:", messageOf(error)),
        );
      }, 30000);
      this.providerRecovery.unref();
    }
  }
  private async recoverProviders() {
    if (this.recoveringProviders || this.stopping) return;
    this.recoveringProviders = true;
    try {
      await this.options.modelAccess?.trial.refresh();
      for (const task of await this.repo.listTasks()) {
        if (
          task.status !== "waiting_provider" ||
          !task.providerRetryAt ||
          Date.parse(task.providerRetryAt) > Date.now() ||
          this.active.has(task.id)
        )
          continue;
        const jobs = await this.boss.findJobs<ResearchJob>(queueName, {
          key: task.id,
        });
        if (
          !jobs.some((job) =>
            ["created", "retry", "active"].includes(job.state),
          )
        )
          await this.enqueue(task.id);
      }
    } finally {
      this.recoveringProviders = false;
    }
  }
  async stop() {
    this.stopping = true;
    clearInterval(this.providerRecovery);
    for (const run of this.active.values())
      run.controller.abort(new Error("Server is shutting down"));
    await this.boss.stop({ graceful: true, timeout: 30000 });
    await Promise.allSettled(
      [...this.active.values()].map((run) => run.runtime.stop()),
    );
    await this.control?.stop();
  }
  signalFor(taskId: string) {
    const active = this.active.get(taskId);
    return active?.turnController
      ? AbortSignal.any([
          active.controller.signal,
          active.turnController.signal,
        ])
      : active?.controller.signal;
  }
  async runtimeStatus(ownerId?: string): Promise<RuntimeStatus> {
    try {
      if (ownerId && this.options.codexConnector) {
        const available = (
          await this.options.codexConnector.models(ownerId)
        ).find((model) => model.hasApiKey);
        if (available)
          return {
            connected: true,
            modelReady: true,
            ready: true,
            authenticated: true,
            model: available.id,
            version: "codex-connector",
            message: "Codex 已连接，可选择当前账号模型",
          };
      }
      if (this.options.modelAccess && ownerId) {
        const auto = await this.options.modelAccess.auto(ownerId);
        return {
          connected: true,
          modelReady: auto.available,
          ready: auto.available,
          authenticated: auto.available,
          model: auto.modelId ?? null,
          version: "ai-sdk",
          message: auto.message,
        };
      }
      const provider = this.options.defaultProvider;
      if (!provider || !provider.apiKey) {
        if (ownerId && this.options.modelRegistry) {
          const accountProvider = (
            await this.options.modelRegistry.listProviders(ownerId)
          ).find(
            (item) =>
              item.enabled &&
              item.status === "available" &&
              item.capabilities.toolCalling,
          );
          if (accountProvider) {
            return {
              ready: true,
              authenticated: true,
              model: accountProvider.modelId,
              version: "ai-sdk",
              message: `已连接 ${accountProvider.displayName || accountProvider.name}`,
            };
          }
        }
        return {
          ready: false,
          authenticated: false,
          model: this.options.model ?? null,
          version: "ai-sdk",
          message: "请在模型设置中添加模型 API Key，或配置服务端默认模型",
        };
      }
      const runtime = await this.controlRuntime();
      return runtime.status();
    } catch (error) {
      return {
        ready: false,
        authenticated: false,
        model: this.options.model ?? null,
        version: null,
        message: messageOf(error),
      };
    }
  }
  async loginRuntime() {
    return {
      supported: false,
      message: "研究服务使用模型设置中的 API Key，不需要单独登录本机运行时",
    };
  }
  async models(ownerId?: string): Promise<BuiltinModel[]> {
    return [
      ...(this.options.defaultProvider?.models ?? []),
      ...((await this.options.modelAccess?.trialBuiltin(ownerId)) ?? []),
      ...(ownerId
        ? ((await this.options.codexConnector?.models(ownerId)) ?? [])
        : []),
    ];
  }
  async assertEvolutionReady(ownerId: string): Promise<void> {
    if (!this.options.toolSettings)
      throw Object.assign(new Error("演化研究需要账户搜索配置服务"), {
        statusCode: 503,
      });
    const tools = await this.options.toolSettings.connection(ownerId);
    if (
      !(["tavily", "exa"] as const).some(
        (name) => tools.providers[name].enabled && tools.providers[name].apiKey,
      )
    )
      throw Object.assign(
        new Error("演化研究需要先为当前账户配置 Tavily 或 Exa 搜索 API"),
        { statusCode: 422 },
      );
  }
  /** RSI uses one explicit configured connection for both arms of its fixed comparison. */
  async strategyModel(ownerId: string): Promise<{
    selection: ModelSelection;
    connection: ProviderRuntimeOptions;
  }> {
    let providerId: string | undefined;
    if (this.options.modelAccess) {
      const selected = await this.options.modelAccess.auto(ownerId);
      if (selected.source === "custom") {
        if (!selected.available)
          throw Object.assign(new Error(selected.message), { statusCode: 503 });
        providerId = selected.providerId;
      }
    } else if (this.options.modelRegistry) {
      providerId = (
        await this.options.modelRegistry.listProviders(ownerId)
      ).find(
        (provider) =>
          provider.enabled &&
          provider.status === "available" &&
          provider.capabilities.toolCalling,
      )?.id;
    }
    if (providerId && !this.options.modelRegistry)
      throw Object.assign(new Error("账户模型配置服务尚未启用"), {
        statusCode: 503,
      });
    if (providerId && this.options.modelRegistry) {
      const provider = await this.options.modelRegistry.getProvider(
        ownerId,
        providerId,
      );
      if (
        !provider ||
        !provider.enabled ||
        provider.status !== "available" ||
        !provider.capabilities.toolCalling
      )
        throw Object.assign(
          new Error("账户默认模型不可用，请在模型设置中重新测试连接"),
          { statusCode: 503 },
        );
      const apiKey = await this.options.modelRegistry.apiKey(
        ownerId,
        providerId,
      );
      if (!apiKey)
        throw Object.assign(new Error("账户默认模型缺少 API Key"), {
          statusCode: 503,
        });
      return {
        selection: {
          mode: "explicit",
          source: "custom",
          providerId,
          modelId: provider.modelId,
        },
        connection: {
          protocol: provider.protocol as ProviderRuntimeOptions["protocol"],
          adapter: provider.configuration?.adapter,
          profile: provider.configuration?.profile,
          baseUrl: provider.baseUrl,
          fullUrl: provider.fullUrl,
          apiKey,
          providerId,
          model: provider.modelId,
        },
      };
    }
    const configured = this.options.defaultProvider;
    const model = this.options.model ?? configured?.models[0]?.id;
    if (!configured?.apiKey || !model)
      throw Object.assign(
        new Error(
          "RSI 固定对照评测需要配置账户默认 API 模型；平台体验的新任务额度不能用于批量对照评测",
        ),
        { statusCode: 503 },
      );
    return {
      selection: {
        mode: "explicit",
        source: "builtin",
        providerId: configured.providerId,
        modelId: model,
      },
      connection: { ...configured, model },
    };
  }

  private async controlRuntime() {
    if (!this.control) this.control = this.runtime();
    await this.control.start();
    return this.control;
  }
  private runtime(
    taskId?: string,
    model?: string,
    provider?: Omit<ProviderRuntimeOptions, "model" | "mcp" | "onEvent">,
    delegationConcurrency = 3,
    researchLoop?: ResearchLoop,
  ) {
    const selected = provider ?? this.options.defaultProvider;
    if (!selected?.apiKey) throw new Error("尚未配置可用的模型 API Key");
    const selectedModel =
      model ??
      this.options.model ??
      this.options.defaultProvider?.models[0]?.id;
    if (!selectedModel) throw new Error("尚未配置可用的模型");
    return new AiSdkRuntime({
      ...selected,
      model: selectedModel,
      delegationConcurrency,
      researchLoop,
      ...(taskId
        ? {
            beforeRequest: async () => {
              await this.admitEvolution(taskId, "model", randomUUID());
              await selected.beforeRequest?.();
            },
            beforeTool: async (_name: string, operationId: string) =>
              this.admitEvolution(taskId, "tool", operationId),
          }
        : {}),
      ...(taskId
        ? { checkpoints: new RepositoryCheckpointStore(this.repo, taskId) }
        : {}),
      ...(taskId
        ? { onEvent: (event: RuntimeEvent) => this.accountUsage(taskId, event) }
        : {}),
      ...(taskId
        ? {
            mcp: {
              url: this.options.origin + "/mcp/" + taskId,
              bearerToken: taskToken(this.options.secret, taskId),
              roleTokens: {
                investigator: taskToken(
                  this.options.secret,
                  taskId,
                  "investigator",
                ),
                writer: taskToken(this.options.secret, taskId, "writer"),
                reviewer: taskToken(this.options.secret, taskId, "reviewer"),
              },
            },
          }
        : {}),
    });
  }
  private async taskRuntime(
    taskId: string,
    task: ResearchTask,
    model?: string,
  ) {
    const selection = task.modelSelection;
    if (
      selection?.mode === "explicit" &&
      selection.source === "builtin" &&
      selection.providerId.startsWith("codex:")
    ) {
      if (
        !task.ownerId ||
        !this.options.codexConnector ||
        !this.options.modelAccess
      )
        throw new Error("Codex 连接尚未配置");
      if (task.agentRevisionId)
        throw new Error(
          "此任务绑定了独立沙箱 Agent 版本，不能自动切换到 Codex 执行器",
        );
      await this.options.codexConnector.assertSelectable(
        task.ownerId,
        selection.providerId,
        selection.modelId,
      );
      const binding = await this.options.modelAccess.bind(task);
      return this.options.codexConnector.createRuntime(
        task.ownerId,
        binding.providerId,
        {
          taskId,
          model: binding.modelId,
          mcp: {
            url:
              (this.options.publicOrigin ?? this.options.origin) +
              "/mcp/" +
              taskId,
            bearerToken: taskToken(this.options.secret, taskId),
            roleTokens: {
              reviewer: taskToken(this.options.secret, taskId, "reviewer"),
              investigator: taskToken(
                this.options.secret,
                taskId,
                "investigator",
              ),
              writer: taskToken(this.options.secret, taskId, "writer"),
            },
          },
        },
        (event: RuntimeEvent) => this.accountUsage(taskId, event),
      );
    }
    const delegationConcurrency =
      task.ownerId && this.options.toolSettings
        ? (await this.options.toolSettings.get(task.ownerId)).limits
            .subagentConcurrency
        : 3;
    if (this.options.modelAccess) {
      const connection = await this.options.modelAccess.connection(task);
      const experiment = await this.evolutionRun(taskId);
      if (
        experiment &&
        modelConfigurationHash(connection) !==
          experiment.models.research.configurationHash
      )
        throw new Error("实验绑定的模型配置已变化，必须暂停核查");
      const mapping = await this.repo.getSetting<{ revisionId: string }>(
        "evolution-task:" + taskId,
      );
      const revisionId = task.agentRevisionId ?? mapping?.revisionId;
      let researchLoop: ResearchLoop | undefined;
      if (revisionId) {
        if (!task.ownerId || !this.evolution)
          throw new Error("Agent 版本执行器未配置");
        const revision = await this.evolution.store.getRevision(
          task.ownerId,
          revisionId,
        );
        if (!revision) throw new Error("研究绑定的 Agent 版本不存在");
        const status = await this.evolution.worker.status();
        if (!status.available) throw new Error(status.message);
        researchLoop = this.evolution.worker.researchLoop(revision);
      }
      return this.runtime(
        taskId,
        connection.model,
        connection,
        delegationConcurrency,
        researchLoop,
      );
    }
    if (
      selection?.mode === "explicit" &&
      selection.source === "custom" &&
      this.options.modelRegistry
    ) {
      const ownerId = task.ownerId;
      if (!ownerId) throw new Error("研究任务缺少账户归属信息");
      const provider = await this.options.modelRegistry.getProvider(
        ownerId,
        selection.providerId,
      );
      if (!provider || !provider.enabled || provider.status !== "available")
        throw new Error("所选自定义模型不可用，请在模型设置中重新测试连接");
      const apiKey = await this.options.modelRegistry.apiKey(
        ownerId,
        provider.id,
      );
      if (!apiKey) throw new Error("所选自定义模型缺少 API Key");
      return this.runtime(taskId, model ?? provider.modelId, {
        protocol: provider.protocol as ProviderRuntimeOptions["protocol"],
        baseUrl: provider.baseUrl,
        apiKey,
        providerId: provider.id,
        fullUrl: provider.fullUrl,
      });
    }
    if (selection?.mode === "explicit" && selection.source === "custom")
      throw new Error("模型服务尚未配置");
    if (selection?.mode === "explicit" && selection.source === "builtin") {
      const builtin = this.options.defaultProvider?.models.find(
        (item) =>
          item.providerId === selection.providerId &&
          item.id === selection.modelId,
      );
      if (!builtin) throw new Error("所选内置模型不存在");
      return this.runtime(taskId, selection.modelId);
    }
    if (
      selection?.mode !== "explicit" &&
      !this.options.defaultProvider?.apiKey &&
      this.options.modelRegistry &&
      task.ownerId
    ) {
      const accountProvider = (
        await this.options.modelRegistry.listProviders(task.ownerId)
      ).find(
        (item) =>
          item.enabled &&
          item.status === "available" &&
          item.capabilities.toolCalling,
      );
      if (accountProvider) {
        const apiKey = await this.options.modelRegistry.apiKey(
          task.ownerId,
          accountProvider.id,
        );
        if (apiKey)
          return this.runtime(taskId, model ?? accountProvider.modelId, {
            protocol: accountProvider.protocol,
            baseUrl: accountProvider.baseUrl,
            apiKey,
            providerId: accountProvider.id,
            fullUrl: accountProvider.fullUrl,
          });
      }
    }
    return this.runtime(
      taskId,
      model ?? (selection?.mode === "explicit" ? selection.modelId : undefined),
    );
  }
  /** User messages are durable before this notification; interruption is only a scheduling hint. */
  async receive(taskId: string) {
    const state = await this.conversation.state(taskId);
    const active = this.active.get(taskId);
    if (!active) return this.enqueue(taskId);
    active.wakeRequested = true;
    if (
      state.messages.some(
        (message) =>
          message.role === "user" &&
          message.priority === "immediate" &&
          ["received", "queued"].includes(message.status),
      )
    ) {
      active.priorityInterrupt = true;
      active.turnController?.abort(
        new Error("A user message is ready for the author"),
      );
    }
  }
  async enqueue(taskId: string, message?: string) {
    const task = await this.repo.getTask(taskId);
    if (!task) throw new Error("研究任务不存在");
    if (task.status === "failed" && !this.active.has(taskId)) {
      const key = `conversation-execution:${taskId}`;
      const execution = await this.repo.getSetting<ConversationExecution>(key);
      if (execution?.preparation) {
        delete execution.preparation;
        await this.repo.setSetting(key, execution);
      }
    }
    if (this.options.modelAccess && !this.active.has(taskId)) {
      try {
        await this.options.modelAccess.bind(task);
      } catch (error) {
        const access = modelAccessError(error);
        await this.repo.updateTask(taskId, {
          status: "waiting_provider",
          phase: "等待模型配置或额度恢复",
          error: messageOf(error),
          providerRetryAt: access?.resetAt ?? null,
        });
        await this.repo.appendEvent(taskId, "status", {
          status: "waiting_provider",
          error: messageOf(error),
        });
        return;
      }
    }
    if (!this.active.has(taskId))
      await this.repo.updateTask(taskId, {
        status: "queued",
        phase: "等待研究",
        error: null,
        providerRetryAt: null,
      });
    const id = await this.boss.send(
      queueName,
      { taskId, ...(message ? { message } : {}) },
      { singletonKey: taskId, group: { id: taskId } },
    );
    if (!id) throw new Error("研究任务未能加入执行队列");
    await this.repo.appendEvent(taskId, "status", {
      status: this.active.has(taskId) ? "running" : "queued",
      jobId: id,
      followup: Boolean(message),
    });
  }
  async cancel(taskId: string) {
    const task = await this.repo.getTask(taskId);
    if (!task) throw new Error("研究任务不存在");
    // Abort external work before waiting for its transaction lock (for example chart rendering).
    this.active
      .get(taskId)
      ?.controller.abort(new Error("User cancelled research"));
    await this.repo.withTaskTransaction(taskId, async (tx) => {
      await tx.updateTask(taskId, { status: "cancelled", phase: "研究已取消" });
    });
    const jobs = await this.boss.findJobs<ResearchJob>(queueName, {
      key: taskId,
    });
    const pending = jobs
      .filter((job) => ["created", "retry", "active"].includes(job.state))
      .map((job) => job.id);
    if (pending.length) await this.boss.cancel(queueName, pending);
    await this.repo.appendEvent(taskId, "status", { status: "cancelled" });
    await this.onTaskFinished?.(taskId);
  }
  private persistBudget(taskId: string) {
    const run = this.active.get(taskId);
    if (!run?.budget) return Promise.resolve();
    const snapshot: ExecutionUsage = {
      elapsedMs: run.accumulatedMs + Date.now() - run.startedAt,
      toolCalls: run.toolCalls,
      tokens: Object.fromEntries(run.tokens),
      modelUsage: run.modelUsage,
      nextPass: run.nextPass,
    };
    const previous = this.budgetTails.get(taskId) ?? Promise.resolve();
    const next = previous.then(async () => {
      await this.repo.setSetting("execution-usage:" + taskId, snapshot);
      const experiment = await this.evolutionRun(taskId);
      if (experiment) {
        await this.evolution!.store.recordElapsed(
          experiment.ownerId,
          experiment.id,
          "research:" + taskId,
          snapshot.elapsedMs!,
        );
        const current = await this.evolution!.store.getRun(
          experiment.ownerId,
          experiment.id,
        );
        if (current && !["queued", "running"].includes(current.status))
          run.controller.abort(new Error("演化实验已暂停或达到资源上限"));
      }
    });
    this.budgetTails.set(
      taskId,
      next.catch((error) => {
        run.controller.abort(
          new Error("研究用量记录无法保存：" + messageOf(error)),
        );
      }),
    );
    return next;
  }
  private async accountUsage(taskId: string, event: RuntimeEvent) {
    await observeNativeSearch(this.repo, taskId, event);
    if (event.method === "model/usage") {
      const experiment = await this.evolutionRun(taskId);
      if (experiment) {
        const amount = record(event.params).tokens;
        if (
          typeof amount !== "number" ||
          !Number.isSafeInteger(amount) ||
          amount < 0
        ) {
          experiment.status = "paused";
          experiment.pauseReason = "模型未提供可核验的 token 用量";
          await this.evolution!.store.saveRun(experiment);
          throw new Error(experiment.pauseReason);
        }
        await this.evolution!.store.recordUsage(
          experiment.ownerId,
          experiment.id,
          taskId + ":tokens:" + String(record(event.params).requestId),
          { tokens: amount },
        );
      }
      return;
    }
    const run = this.active.get(taskId);
    if (!run?.budget) return;
    const params = record(event.params);
    if (
      event.method === "item/started" &&
      ["webSearch", "mcpToolCall"].includes(String(record(params.item).type))
    )
      run.toolCalls++;
    if (event.method === "thread/tokenUsage/updated") {
      const details = record(record(params.tokenUsage).total);
      const total = details.totalTokens;
      const turnId = String(params.turnId ?? params.threadId);
      const previous = run.modelUsage[turnId] ?? { totalTokens: 0 };
      const metrics = { ...previous };
      for (const key of [
        "totalTokens",
        "inputTokens",
        "outputTokens",
        "modelRequests",
        "modelSteps",
        "costUsd",
        "costReportedSteps",
      ] as const) {
        const value = details[key];
        if (typeof value === "number" && Number.isFinite(value) && value >= 0)
          metrics[key] = Math.max(metrics[key] ?? 0, value);
      }
      run.modelUsage[turnId] = metrics;
      if (typeof total === "number")
        run.tokens.set(
          String(params.turnId ?? params.threadId),
          Math.max(
            run.tokens.get(String(params.turnId ?? params.threadId)) ?? 0,
            total,
          ),
        );
    }
    const tokens = [...run.tokens.values()].reduce((a, b) => a + b, 0);
    const budgetError = executionBudgetError(run.budget, {
      toolCalls: run.toolCalls,
      tokens,
      nextPass: run.nextPass,
    });
    if (budgetError) run.controller.abort(budgetError);
    return this.persistBudget(taskId);
  }
  private event(taskId: string, event: RuntimeEvent) {
    const active = this.active.get(taskId);
    if (event.method === "runtime/noProgress" && active)
      active.noProgress = true;
    const context = { runId: active?.runId, review: active?.review };
    const previous = this.eventTails.get(taskId) ?? Promise.resolve();
    const next = previous.then(() => this.persistEvent(taskId, event, context));
    this.eventTails.set(
      taskId,
      next.catch(() => undefined),
    );
    return next;
  }
  private async persistEvent(
    taskId: string,
    event: RuntimeEvent,
    context: { runId?: string; review?: boolean },
  ) {
    const params = record(event.params);
    const active = this.active.get(taskId);
    if (
      event.method === "research/child" &&
      typeof params.threadId === "string"
    ) {
      const previous = (
        await this.repo.listEntities<{ id: string; taskId: string }>(
          taskId,
          "investigations",
        )
      ).find((item) => item.id === params.threadId);
      await this.repo.saveEntity("investigations", {
        ...previous,
        id: params.threadId,
        taskId,
        ...params,
        updatedAt: new Date().toISOString(),
      });
      await this.repo.appendEvent(taskId, "research.investigation", params);
      return;
    }
    if (["investigator", "writer"].includes(String(params.agentRole))) {
      if (event.method !== "item/agentMessage/delta")
        await this.repo.appendEvent(taskId, "research.child_activity", {
          ...params,
          method: event.method,
        });
      return;
    }
    if (event.method === "turn/started" && !context.review) {
      const turn = record(params.turn);
      await this.repo.updateTask(taskId, {
        turnId: typeof turn.id === "string" ? turn.id : null,
      });
    } else if (event.method === "item/agentMessage/delta" && !context.review) {
      await this.repo.appendEvent(taskId, "agent.delta", {
        text: params.delta ?? "",
        itemId: params.itemId ?? "",
        runId: context.runId ?? null,
      });
    } else if (event.method === "item/completed") {
      const item = record(params.item);
      if (
        context.runId &&
        item.type === "mcpToolCall" &&
        ["ask_user", "present_plan"].includes(String(item.tool)) &&
        item.status !== "failed" &&
        !item.error
      ) {
        const state = await this.conversation.state(taskId);
        if (
          active?.runId === context.runId &&
          ["awaiting_answers", "awaiting_plan"].includes(state.stage)
        ) {
          active.waitingForUser = true;
          active.turnController?.abort(
            new Error("The next step requires the user's answer"),
          );
        }
      }
      if (
        item.type === "agentMessage" &&
        typeof item.text === "string" &&
        item.text.trim()
      ) {
        if (context.review) return;
        if (context.runId)
          await this.conversation.reply(taskId, context.runId, {
            content: item.text,
            phase: item.phase === "final_answer" ? "delivery" : "commentary",
            itemId: typeof item.id === "string" ? item.id : null,
          });
        else
          await this.repo.appendEvent(taskId, "message.assistant", {
            text: item.text,
            phase: item.phase ?? null,
            itemId: item.id,
            runId: context.runId ?? null,
          });
      } else if (!["reasoning", "userMessage"].includes(String(item.type))) {
        const operation = operationFields(
          item,
          item.error ? "failed" : String(item.status ?? "completed"),
        );
        if (active && typeof item.id === "string") {
          active.currentOperationId = item.id;
          active.currentOperationLabel = String(
            item.type === "commandExecution"
              ? `运行命令 ${item.command ?? ""}`
              : item.type === "mcpToolCall"
                ? `${item.server ?? "mcp"}.${item.tool ?? "unknown"}`
                : item.type === "webSearch"
                  ? `检索 ${item.query ?? "公开资料"}`
                  : (item.tool ?? item.type),
          ).trim();
          if (!item.error && item.status !== "failed")
            active.lastSuccessfulOperation = active.currentOperationLabel;
          active.lastOperationDetails = operation;
          if (item.error || item.status === "failed")
            active.lastRuntimeError = {
              method: "item/completed",
              details: operation,
            };
        }
        await this.repo.appendEvent(taskId, "tool", {
          ...operation,
          runId: context.runId ?? null,
        });
      }
    } else if (event.method === "item/started") {
      const item = record(params.item);
      if (
        !["agentMessage", "reasoning", "userMessage"].includes(
          String(item.type),
        )
      ) {
        if (context.runId) {
          const activities: Record<string, string> = {
            source_fetch: "正在读取并保存公开资料",
            evidence_list: context.review
              ? "正在核对报告引用的原始资料"
              : "正在阅读已保存的资料",
            claim_add: "正在整理公开观点及其原文依据",
            consensus_freeze: "正在保存本次公开观点的共识画像",
            hypothesis_add: "正在记录有证据支持的候选洞察",
            report_save: "正在保存研究报告",
            research_assess: "正在检查报告与证据的一致性",
            calculate: "正在核算关键数据",
            ask_user: "正在整理需要你确认的问题",
            present_plan: "正在准备可查看和修改的研究计划",
            deliver: "正在准备可打开的研究成果",
          };
          const activity =
            item.type === "webSearch"
              ? `正在检索公开资料${item.query ? `：${item.query}` : ""}`
              : item.type === "commandExecution"
                ? `正在运行命令${item.command ? `：${item.command}` : ""}`
                : (activities[String(item.tool)] ??
                  (item.type === "mcpToolCall" && item.tool
                    ? `正在调用 ${item.server ?? "mcp"}.${item.tool}`
                    : undefined));
          if (activity)
            await this.conversation.activity(taskId, context.runId, activity);
        }
        const operation = operationFields(item, "running");
        if (active && typeof item.id === "string") {
          active.currentOperationId = item.id;
          active.currentOperationLabel = String(
            item.type === "commandExecution"
              ? `运行命令 ${item.command ?? ""}`
              : item.type === "mcpToolCall"
                ? `${item.server ?? "mcp"}.${item.tool ?? "unknown"}`
                : item.type === "webSearch"
                  ? `检索 ${item.query ?? "公开资料"}`
                  : (item.tool ?? item.type),
          ).trim();
          active.lastOperationDetails = operation;
        }
        await this.repo.appendEvent(taskId, "tool", {
          ...operation,
          runId: context.runId ?? null,
        });
      }
    } else if (event.method === "thread/tokenUsage/updated") {
      await this.repo.appendEvent(taskId, "usage", {
        tokenUsage: boundedValue(params.tokenUsage),
      });
    } else if (
      event.method === "error" ||
      event.method.startsWith("runtime/")
    ) {
      const details = record(params);
      const itemId =
        typeof details.itemId === "string" ? details.itemId : undefined;
      const command =
        typeof details.command === "string" ? details.command : undefined;
      const cwd = typeof details.cwd === "string" ? details.cwd : undefined;
      const status =
        event.method === "runtime/requestDenied"
          ? "failed"
          : event.method === "runtime/requestApproval"
            ? details.autoApproved === true
              ? "completed"
              : "running"
            : undefined;
      await this.repo.appendEvent(taskId, "runtime", {
        method: event.method,
        runId: context.runId ?? null,
        ...(itemId ? { operationId: itemId, itemId } : {}),
        ...(command ? { command } : {}),
        ...(cwd ? { cwd } : {}),
        ...(status ? { status } : {}),
        details: boundedValue(params),
      });
      if (active) {
        active.lastOperationDetails = {
          method: event.method,
          ...(command ? { command } : {}),
          ...(cwd ? { cwd } : {}),
          details: boundedValue(params),
        };
        if (event.method === "error" || event.method === "runtime/noProgress")
          active.lastRuntimeError = {
            method: event.method,
            details: boundedValue(params),
          };
      }
      if (event.method === "runtime/noProgress" && context.runId)
        await this.conversation.activity(
          taskId,
          context.runId,
          "连续 5 分钟没有收到运行事件，正在请求运行时停止",
        );
    }
  }
  private async updateExecutionState(
    taskId: string,
    patch: Partial<ResearchTask>,
  ) {
    return this.repo.withTaskTransaction(taskId, async (tx) => {
      if ((await tx.getTask(taskId))?.status === "cancelled") return false;
      await tx.updateTask(taskId, patch);
      return true;
    });
  }

  private markWaitingForUser(
    taskId: string,
    stage: ConversationState["stage"],
  ) {
    return this.updateExecutionState(taskId, {
      status: "waiting_user",
      phase:
        stage === "awaiting_plan" ? "等待确认研究计划" : "等待回答研究问题",
      error: null,
    });
  }

  private pendingMessages(state: ConversationState) {
    return state.messages.filter(
      (message) =>
        message.role === "user" &&
        ["received", "queued"].includes(message.status),
    );
  }

  private async finishConversationRun(
    taskId: string,
    status: "completed" | "interrupted" | "waiting_user",
    summary: string,
  ) {
    const active = this.active.get(taskId)!;
    await this.eventTails.get(taskId);
    if (active.runId)
      await this.conversation.finishRun(taskId, active.runId, {
        status,
        summary,
      });
    active.runId = undefined;
    active.turnController = undefined;
    active.review = false;
  }

  /** A turn interruption preserves the job and author thread. Only cancellation aborts the job. */
  private async conversationTurn<T>(
    taskId: string,
    work: (signal: AbortSignal) => Promise<T>,
  ) {
    const active = this.active.get(taskId)!;
    active.controller.signal.throwIfAborted();
    active.turnController = new AbortController();
    const signal = AbortSignal.any([
      active.controller.signal,
      active.turnController.signal,
    ]);
    if (active.priorityInterrupt)
      active.turnController.abort(new Error("User input is waiting"));
    try {
      const value = await work(signal);
      active.controller.signal.throwIfAborted();
      if (active.priorityInterrupt || active.waitingForUser) return undefined;
      return value;
    } catch (error) {
      if (
        (active.priorityInterrupt || active.waitingForUser) &&
        !active.controller.signal.aborted
      ) {
        if (record(error).code === "ABORTED") return undefined;
        // An unconfirmed interrupt may leave a provider turn alive. Stop this runtime
        // before resuming the author thread; never schedule another turn on it here.
        active.controller.abort(error);
      }
      throw error;
    } finally {
      active.turnController = undefined;
    }
  }

  private async assertModelSwitchAllowed(taskId: string, threadId: string) {
    const checkpoint = await new RepositoryCheckpointStore(
      this.repo,
      taskId,
    ).load(threadId);
    if (checkpoint?.pending.some((operation) => !operation.completed))
      throw Object.assign(
        new Error(
          "原模型会话还有尚未确认的工具操作。请切回原模型连接并继续研究，确认操作结果后再切换模型；原会话和进度已保留。",
        ),
        {
          code: "MODEL_SWITCH_PENDING_OPERATION",
          resumable: true,
          previousThreadId: threadId,
        },
      );
  }

  private async researchTurn(
    runtime: ResearchRuntime,
    options: Parameters<ResearchRuntime["runTurn"]>[0],
  ) {
    for (let segment = 0; ; segment++) {
      options.signal?.throwIfAborted();
      try {
        return await runtime.runTurn(options);
      } catch (error) {
        if (failureCode(error) !== "AGENT_STEP_LIMIT" || segment >= 9)
          throw error;
        options = {
          ...options,
          prompt:
            "Continue the same research from its saved state and completed tool receipts. Inspect unresolved questions, preserve frozen samples, and complete the report when evidence is sufficient. Do not repeat completed searches.",
        };
      }
    }
  }
  private async executeConversation(
    taskId: string,
    runtime: ResearchRuntime,
    authorThreadId: string,
    strategy: StrategyVersion,
    model: string | null,
    initialPlanning: boolean,
    initialSelection: ModelSelection | undefined,
  ) {
    let activeModelSelection = initialSelection;
    let planning = initialPlanning;
    const active = this.active.get(taskId)!;
    let state = await this.conversation.state(taskId);
    if (state.activeRunId)
      await this.conversation.finishRun(taskId, state.activeRunId, {
        status: "interrupted",
        summary: "服务恢复后继续处理已保存的对话",
      });
    const savedExecution = await this.repo.getSetting<ConversationExecution>(
      "conversation-execution:" + taskId,
    );
    const execution: ConversationExecution = savedExecution ?? {
      phase: (await this.repo.getTask(taskId))?.reportMarkdown.trim()
        ? "review"
        : "research",
      correction: 0,
    };
    const persistExecution = () =>
      this.repo.setSetting("conversation-execution:" + taskId, execution);
    let passed = false;
    for (;;) {
      active.controller.signal.throwIfAborted();
      active.wakeRequested = false;
      active.priorityInterrupt = false;
      active.waitingForUser = false;
      state = await this.conversation.state(taskId);
      const pending = this.pendingMessages(state);
      const requestedModel = pending.at(-1)?.model;
      if (
        requestedModel &&
        JSON.stringify(requestedModel) !== JSON.stringify(activeModelSelection)
      ) {
        await this.assertModelSwitchAllowed(taskId, authorThreadId);
        await runtime.stop();
        await this.options.modelAccess?.trial.budget.release(taskId);
        const latestTask = await this.repo.getTask(taskId);
        if (!latestTask) throw new Error("研究任务不存在");
        runtime = await this.taskRuntime(
          taskId,
          latestTask,
          requestedModel.mode === "explicit"
            ? requestedModel.modelId
            : undefined,
        );
        active.runtime = runtime;
        const nextStatus = await runtime.start();
        const nextThread = await runtime.startThread({
          instructions: strategy.instructions,
          planning: state.stage !== "research",
        });
        authorThreadId = nextThread.threadId;
        model = nextThread.model ?? nextStatus.model;
        activeModelSelection = requestedModel;
        const threadProvider =
          nextThread.modelProvider ??
          (await this.repo.getTask(taskId))?.modelBinding?.providerId ??
          null;
        if (threadProvider)
          await this.repo.setSetting(
            `runtime-thread-provider:${taskId}:${nextThread.threadId}`,
            threadProvider,
          );
        await this.repo.updateTask(taskId, {
          threadId: nextThread.threadId,
          model: model,
          modelProvider: threadProvider,
        });
      }
      const awaiting = ["awaiting_answers", "awaiting_plan"].includes(
        state.stage,
      );
      if (awaiting && !pending.length) {
        if (active.wakeRequested) continue;
        await this.markWaitingForUser(taskId, state.stage);
        return;
      }
      const kind: WorkRunKind | undefined =
        state.stage === "clarification"
          ? "clarification"
          : state.stage === "planning"
            ? "planning"
            : pending.length
              ? "reply"
              : execution.phase === "research"
                ? "research"
                : undefined;
      if (kind) {
        const run = await this.conversation.startRun(
          taskId,
          kind,
          pending.map((message) => message.id),
        );
        active.runId = run.id;
        active.review = false;
        const phases: Record<WorkRunKind, string> = {
          clarification: "正在分析研究需求",
          planning: "准备研究计划",
          reply: "处理你的补充",
          research: "检索与研究",
          review: "独立证据复核",
        };
        await this.updateExecutionState(taskId, {
          status: "running",
          phase: phases[kind],
          error: null,
        });
        const nextPlanning = state.stage !== "research";
        if (planning !== nextPlanning) {
          await runtime.resumeThread(authorThreadId, {
            instructions: strategy.instructions,
            planning: nextPlanning,
          });
          planning = nextPlanning;
        }
        const bundle = await this.repo.getBundle(taskId);
        const preparing = kind === "clarification" || kind === "planning";
        if (preparing) {
          const inputHash = createHash("sha256")
            .update(
              JSON.stringify({
                question: bundle.task.question,
                cutoff: bundle.task.asOf,
                stage: state.stage,
                messages: state.messages
                  .filter(
                    (message) =>
                      message.role === "user" && message.status !== "withdrawn",
                  )
                  .map(({ id, content }) => ({ id, content })),
                answers: state.questions
                  .filter((question) => question.status === "answered")
                  .map(({ id, answers }) => ({ id, answers })),
                planId: state.latestPlanId,
              }),
            )
            .digest("hex");
          if (execution.preparation?.inputHash !== inputHash)
            execution.preparation = { inputHash, correctionRequested: false };
          await persistExecution();
          await this.conversation.reply(taskId, run.id, {
            content: execution.preparation.correctionRequested
              ? "模型尚未保存有效的问题或计划，正在重新生成。"
              : kind === "clarification"
                ? "正在分析研究主题和已有要求。"
                : "正在根据研究主题和你的回答制定计划。",
            phase: "commentary",
          });
        }
        let prompt =
          kind === "research"
            ? (execution.repairPrompt ??
              researchPrompt(
                bundle,
                strategy,
                `Approved research plan and clarified requirements: ${JSON.stringify({ plan: state.plans.find((plan) => plan.id === state.latestPlanId), answers: state.questions.filter((question) => question.status === "answered").map((question) => ({ questions: question.questions, answers: question.answers })) })}`,
              ))
            : conversationPrompt(bundle, state, kind, pending);
        if (preparing && execution.preparation?.correctionRequested)
          prompt +=
            "\nThe previous turn saved no valid question or plan. You must now call ask_user for a genuinely missing decision or present_plan for sufficiently clear requirements. Use the complete requirements above; do not substitute prose or a generic template for the tool call. This is the only corrective attempt.";
        const turn = await this.conversationTurn(taskId, (signal) => {
          const turnOptions = {
            threadId: authorThreadId,
            prompt,
            signal,
            onEvent: (event: RuntimeEvent) => this.event(taskId, event),
          };
          return planning
            ? runtime.runTurn(turnOptions)
            : this.researchTurn(runtime, turnOptions);
        });
        if (active.waitingForUser) {
          delete execution.preparation;
          const waiting = await this.conversation.state(taskId);
          await this.conversation.reply(taskId, run.id, {
            content:
              waiting.stage === "awaiting_plan"
                ? "研究计划已准备好。请查看计划卡片，可以修改内容，确认后我会继续研究。"
                : "需要你确认的信息已整理成问题卡片。你可以选择选项，也可以输入自己的要求，提交后我会继续。",
            phase: "delivery",
          });
          await this.finishConversationRun(
            taskId,
            "waiting_user",
            "等待你确认后继续",
          );
          await persistExecution();
          continue;
        }
        if (!turn) {
          await this.finishConversationRun(
            taskId,
            "interrupted",
            "已保存当前进展，正在处理你的消息",
          );
          continue;
        }
        if (turn.status === "interrupted") {
          active.controller.abort(new Error("研究执行已中断"));
          throw active.controller.signal.reason;
        }
        await this.eventTails.get(taskId);
        await this.repo.updateTask(taskId, { turnId: turn.turnId });
        const after = await this.conversation.state(taskId);
        if (
          preparing &&
          !["awaiting_answers", "awaiting_plan"].includes(after.stage)
        ) {
          if (execution.preparation?.correctionRequested)
            throw Object.assign(
              new Error(
                "模型未能生成有效的问题或研究计划，请重试。已有要求和回答已保留。",
              ),
              {
                code: "INTERACTION_OUTPUT_MISSING",
              },
            );
          if (execution.preparation)
            execution.preparation.correctionRequested = true;
          await persistExecution();
          await this.finishConversationRun(
            taskId,
            "completed",
            "正在重新生成问题或计划",
          );
          continue;
        }
        if (preparing) delete execution.preparation;
        if (
          turn.text.trim() &&
          !after.messages.some(
            (message) =>
              message.runId === run.id &&
              message.role === "assistant" &&
              message.phase === "delivery",
          )
        )
          await this.conversation.reply(taskId, run.id, {
            content: turn.text,
            phase: "delivery",
          });
        const waiting = ["awaiting_answers", "awaiting_plan"].includes(
          after.stage,
        );
        await this.finishConversationRun(
          taskId,
          waiting ? "waiting_user" : "completed",
          waiting ? "请查看对话中的问题或研究计划" : "本轮回复已完成",
        );
        if (kind === "research" && !waiting) execution.phase = "review";
        if (
          kind === "reply" &&
          execution.phase !== "research" &&
          (await this.repo.getTask(taskId))?.revision !== bundle.task.revision
        ) {
          if (execution.phase === "complete") {
            execution.correction = 0;
            execution.repairPrompt = undefined;
          }
          execution.phase = "review";
        }
        await persistExecution();
        // Inputs arriving during the turn are processed before any assessment or isolated review.
        continue;
      }

      if (execution.phase === "complete") {
        await this.repo.withTaskTransaction(taskId, async (tx) => {
          active.controller.signal.throwIfAborted();
          if ((await tx.getTask(taskId))?.status !== "cancelled")
            await tx.updateTask(taskId, {
              status: execution.finalStatus ?? "completed",
              phase: "回复已完成，可以继续讨论",
              error: null,
            });
        });
        return;
      }
      const current = await this.repo.getBundle(taskId);
      const programmatic = await this.domain.assess(taskId);
      if (this.pendingMessages(await this.conversation.state(taskId)).length)
        continue;
      let independent: Assessment | undefined;
      if (current.task.reportMarkdown.trim()) {
        const run = await this.conversation.startRun(taskId, "review");
        active.runId = run.id;
        active.review = true;
        await this.updateExecutionState(taskId, {
          status: "running",
          phase: "独立证据复核",
          error: null,
        });
        await this.conversation.reply(taskId, run.id, {
          content:
            current.criteria.length === 0
              ? "报告已保存。该任务缺少事前冻结的任务特定标准，我将进行回顾性独立诊断，逐项核对引用、关键判断和反证，并保留这项方法限制。"
              : "报告已保存。我正在独立核对引用、关键判断和反证；完成后会说明结果与仍需核查的内容。",
          phase: "commentary",
        });
        const assessment = await this.conversationTurn(taskId, (signal) =>
          this.reviewAssessment(taskId, runtime, signal, model),
        );
        if (!assessment) {
          await this.finishConversationRun(
            taskId,
            "interrupted",
            "已暂停复核，正在处理你的消息",
          );
          continue;
        }
        independent = assessment;
        await this.finishConversationRun(
          taskId,
          "completed",
          independent.passed ? "独立证据复核已完成" : "复核发现需要补充的内容",
        );
      }
      passed = programmatic.passed && Boolean(independent?.passed);
      await this.repo.appendEvent(taskId, "assessment", {
        programmatic,
        independent: independent ?? null,
        correction: execution.correction,
        passed,
      });
      // A queued message also takes precedence over repairs and final delivery.
      if (this.pendingMessages(await this.conversation.state(taskId)).length)
        continue;
      if (
        !passed &&
        execution.correction < 3 &&
        needsResearchRepair(programmatic, independent)
      ) {
        execution.correction++;
        execution.phase = "research";
        execution.repairPrompt =
          "Revise the saved research using these actual checks. Preserve frozen criteria and consensus. Explain the material issue and repair it with public evidence where useful. Save and deliver the revised report; do not invent evidence or rewrite criteria to raise scores. Missing preregistered criteria cannot be repaired retrospectively; do not call criteria_freeze for an already-started legacy study. Repair only actual evidence/report defects and preserve the disclosed limitation.\n" +
          JSON.stringify({ programmatic, independent });
        await persistExecution();
        continue;
      }
      const latest = await this.repo.getTask(taskId);
      const finalStatus = latest?.reportMarkdown.trim()
        ? passed
          ? "completed"
          : "completed_with_gaps"
        : "failed";
      if (latest?.reportMarkdown.trim()) {
        const run = await this.conversation.startRun(taskId, "reply");
        active.runId = run.id;
        const delivery = await this.conversation.deliver(taskId, run.id, {
          kind: "report",
          title: latest.title,
          summary: passed
            ? "研究报告与独立证据复核已完成。可以打开报告查看结论、来源和验证条件。"
            : current.criteria.length === 0
              ? "研究报告与回顾性独立诊断已保存。缺少事前冻结的任务特定标准，本次研究未通过完整性检查。"
              : "研究报告已保存，仍有待核查事项。报告保留了证据限制和验证条件。",
        });
        await this.conversation.reply(taskId, run.id, {
          content: `${passed ? "研究已完成，报告通过本次证据检查。" : current.criteria.length === 0 ? "研究报告与回顾性独立诊断已完成；任务缺少事前冻结标准，本次研究未通过完整性检查。" : "研究报告已完成，部分判断仍需进一步核查。"} [打开研究报告](#/research/${taskId}?artifact=${delivery.id})。你可以选中报告内容继续提问，或要求我核查某条结论。`,
          phase: "delivery",
          artifactIds: [delivery.id],
        });
        await this.finishConversationRun(
          taskId,
          "completed",
          "报告已交付，可以继续讨论",
        );
      }
      execution.phase = "complete";
      execution.finalStatus = finalStatus;
      await persistExecution();
      await this.repo.withTaskTransaction(taskId, async (tx) => {
        active.controller.signal.throwIfAborted();
        if ((await tx.getTask(taskId))?.status === "cancelled") return;
        await tx.updateTask(taskId, {
          status: finalStatus,
          phase: passed ? "研究完成" : "研究完成，存在待核查事项",
          error: finalStatus === "failed" ? "未生成可保存的研究报告" : null,
        });
        await tx.appendEvent(taskId, "status", { status: finalStatus });
      });
      return;
    }
  }

  /** Correct transport-level references inside the same read-only reviewer context.
   * Research quality scores and frozen criteria never change to make a retry pass.
   */
  private async reviewAssessment(
    taskId: string,
    runtime: ResearchRuntime,
    signal: AbortSignal,
    fallbackModel: string | null | undefined,
  ): Promise<Assessment> {
    const bundle = await this.repo.getBundle(taskId);
    const request = await this.domain.prepareIndependentReview(taskId, {
      mode: bundle.criteria.length === 0 ? "retrospective" : "standard",
    });
    const onEvent = (event: RuntimeEvent) => this.event(taskId, event);
    const initial = await runtime.review({
      prompt: request.prompt,
      outputSchema: request.outputSchema as Record<string, unknown>,
      signal,
      onEvent,
    });
    let review: TurnResult = initial;
    for (let attempt = 0; ; attempt++) {
      // A returned turn has stopped; preserve the confirmed-interruption contract.
      if (review.status !== "completed" || signal.aborted)
        throw Object.assign(new Error("独立复核已中断"), { code: "ABORTED" });
      const active = this.active.get(taskId);
      if (active) {
        active.currentOperationId = undefined;
        active.currentOperationLabel = "校验独立复核结果";
        active.lastRuntimeError = undefined;
        active.lastOperationDetails = {
          name: "independentReviewValidation",
          reviewerThreadId: review.threadId,
          reviewerTurnId: review.turnId,
          attempt,
        };
      }
      try {
        return await this.domain.saveIndependentReview(
          taskId,
          request,
          review.output,
          {
            threadId: review.threadId,
            turnId: review.turnId,
            model: initial.model ?? fallbackModel ?? "unknown",
            isolated: true,
          },
        );
      } catch (error) {
        if (
          !(error instanceof DomainError) ||
          error.code !== "REVIEW_UNKNOWN_EVIDENCE" ||
          attempt >= 2
        )
          throw error;
        await this.repo.appendEvent(taskId, "review.output_repair", {
          attempt: attempt + 1,
          code: error.code,
          ...error.details,
          reviewerThreadId: review.threadId,
        });
        review = await runtime.runTurn({
          threadId: initial.threadId,
          prompt:
            "上一份独立复核未保存：引用了不属于当前任务证据目录的编号。" +
            "请在当前独立复核上下文中重新核查这些引用，按来源实际内容和目录中的原始 ID 修正，" +
            "不能猜测或按相似编号替换。无法找到依据时应如实保留问题，并使用空证据列表。" +
            "保持评分规则和冻结标准，返回符合原 schema 的完整复核 JSON。错误详情：" +
            JSON.stringify(error.details),
          outputSchema: request.outputSchema as Record<string, unknown>,
          signal,
          onEvent,
        });
      }
    }
  }

  private async execute(job: Job<ResearchJob>) {
    const { taskId, message } = job.data;
    const experiment = await this.evolutionRun(taskId);
    if (experiment && !["queued", "running"].includes(experiment.status))
      return;
    const task = await this.repo.getTask(taskId);
    if (!task || task.status === "cancelled") return;
    const controller = new AbortController();
    const abort = () => controller.abort(job.signal.reason);
    job.signal.addEventListener("abort", abort, { once: true });
    if (job.signal.aborted) abort();
    const evaluation = await this.repo.getSetting<{
      model: string;
      budget: { maxToolCalls: number; maxTokens: number; maxRevisions: number };
    }>("evaluation-task:" + taskId);
    const initialConversation = await this.conversation.state(taskId);
    if (
      !evaluation &&
      initialConversation.mode === "interactive" &&
      ["awaiting_answers", "awaiting_plan"].includes(
        initialConversation.stage,
      ) &&
      !this.pendingMessages(initialConversation).length
    ) {
      if (initialConversation.activeRunId)
        await this.conversation.finishRun(
          taskId,
          initialConversation.activeRunId,
          {
            status: "waiting_user",
            summary: "已恢复保存的问题或计划，等待你确认",
          },
        );
      await this.markWaitingForUser(taskId, initialConversation.stage);
      job.signal.removeEventListener("abort", abort);
      return;
    }
    const requestedModel =
      evaluation?.model ??
      (task.modelSelection?.mode === "explicit"
        ? task.modelSelection.modelId
        : undefined);
    let runtime: ResearchRuntime;
    let previousThreadProvider: string | null = null;
    try {
      if (task.threadId) {
        const key = `runtime-thread-provider:${taskId}:${task.threadId}`;
        previousThreadProvider =
          (await this.repo.getSetting<string>(key)) ??
          task.modelBinding?.providerId ??
          task.modelProvider ??
          null;
        // Preserve the old thread's identity before bind() records the new
        // selection. A failed startup must remain safe to retry.
        if (previousThreadProvider)
          await this.repo.setSetting(key, previousThreadProvider);
      }
      runtime = await this.taskRuntime(taskId, task, requestedModel);
    } catch (error) {
      const access = modelAccessError(error);
      await this.updateExecutionState(taskId, {
        status: "waiting_provider",
        phase: "等待模型配置或额度恢复",
        error: messageOf(error),
        providerRetryAt: access?.resetAt ?? null,
      });
      await this.repo.appendEvent(taskId, "status", {
        status: "waiting_provider",
        error: messageOf(error),
      });
      job.signal.removeEventListener("abort", abort);
      return;
    }
    const limits =
      task.ownerId && this.options.toolSettings
        ? (await this.options.toolSettings.get(task.ownerId)).limits
        : null;
    const budget =
      evaluation?.budget ??
      (limits
        ? {
            maxToolCalls: limits.maxToolCalls,
            maxTokens: limits.maxTokens,
            maxRevisions: 3,
          }
        : undefined);
    const usage = budget
      ? await this.repo.getSetting<ExecutionUsage>("execution-usage:" + taskId)
      : null;
    const durationTimer = limits
      ? setTimeout(
          () =>
            controller.abort(
              new Error("研究执行时间已达到配置上限，进度已保存"),
            ),
          Math.max(1, limits.maxDurationMs - (usage?.elapsedMs ?? 0)),
        )
      : undefined;
    durationTimer?.unref();
    this.active.set(taskId, {
      controller,
      runtime,
      jobId: job.id,
      budget,
      accumulatedMs: usage?.elapsedMs ?? 0,
      startedAt: Date.now(),
      toolCalls: usage?.toolCalls ?? 0,
      tokens: new Map(Object.entries(usage?.tokens ?? {})),
      modelUsage: usage?.modelUsage ?? {},
      nextPass: usage?.nextPass ?? 0,
      priorityInterrupt: false,
      waitingForUser: false,
      wakeRequested: false,
    });
    const evolutionHeartbeat = experiment
      ? setInterval(() => {
          void this.persistBudget(taskId).catch((error) =>
            controller.abort(error),
          );
        }, 5000)
      : undefined;
    evolutionHeartbeat?.unref();
    let cleanupError: unknown;
    let activeAtCleanup: ActiveResearch | undefined;
    try {
      await (async () => {
        const restoredBudgetError =
          budget && usage
            ? executionBudgetError(
                budget,
                {
                  toolCalls: usage.toolCalls,
                  tokens: Object.values(usage.tokens).reduce(
                    (a, b) => a + b,
                    0,
                  ),
                  nextPass: usage.nextPass,
                },
                true,
              )
            : undefined;
        if (restoredBudgetError) {
          controller.abort(restoredBudgetError);
          throw restoredBudgetError;
        }
        await mkdir(join(this.options.dataDir, "runs", taskId), {
          recursive: true,
        });
        const status = await runtime.start();
        controller.signal.throwIfAborted();
        if (!status.ready) {
          await this.updateExecutionState(taskId, {
            status: "waiting_provider",
            phase: status.message,
            error: status.message,
          });
          return;
        }
        await this.repo.withTaskTransaction(taskId, async (tx) => {
          controller.signal.throwIfAborted();
          if ((await tx.getTask(taskId))?.status === "cancelled")
            throw new Error("研究已取消");
          await tx.updateTask(taskId, {
            status: "running",
            phase:
              !evaluation && initialConversation.mode === "interactive"
                ? initialConversation.stage === "clarification"
                  ? "明确研究需求"
                  : initialConversation.stage === "planning"
                    ? "准备研究计划"
                    : "处理你的补充"
                : "检索与研究",
            model: status.model,
            error: null,
          });
        });
        await this.repo.appendEvent(taskId, "status", {
          status: "running",
          model: status.model,
        });
        const strategy = await this.repo.getStrategy(task.strategyVersion);
        if (!strategy) throw new Error("研究策略不存在");
        const bundle = await this.repo.getBundle(taskId);
        const conversation = await this.conversation.state(taskId);
        const interactive = !evaluation && conversation.mode === "interactive";
        const threadOptions = {
          instructions: strategy.instructions,
          planning: interactive && conversation.stage !== "research",
        };
        let thread: Awaited<ReturnType<ResearchRuntime["startThread"]>>;
        const selectedProvider =
          task.modelSelection?.mode === "explicit"
            ? task.modelSelection.providerId
            : ((await this.repo.getTask(taskId))?.modelBinding?.providerId ??
              this.options.defaultProvider?.providerId);
        const connectorChanged =
          task.threadId &&
          selectedProvider &&
          selectedProvider !== previousThreadProvider &&
          (selectedProvider.startsWith("codex:") ||
            previousThreadProvider?.startsWith("codex:"));
        if (connectorChanged) {
          await this.assertModelSwitchAllowed(taskId, task.threadId!);
          thread = await runtime.startThread(threadOptions);
          await this.repo.appendEvent(taskId, "runtime.model_switched", {
            previousThreadId: task.threadId,
            threadId: thread.threadId,
            reason:
              "execution provider changed; research records and prior thread retained",
          });
        } else if (task.threadId) {
          try {
            thread = await runtime.resumeThread(task.threadId, {
              ...threadOptions,
            });
          } catch (error) {
            const modelChanged =
              failureCode(error) === "CHECKPOINT_MODEL_MISMATCH";
            if (modelChanged)
              await this.assertModelSwitchAllowed(taskId, task.threadId);
            else if (
              task.turnId ||
              !/no rollout|rollout.*not found/i.test(messageOf(error))
            )
              throw error;
            thread = await runtime.startThread({ ...threadOptions });
            await this.repo.appendEvent(
              taskId,
              modelChanged
                ? "runtime.model_switched"
                : "runtime.thread_recovered",
              {
                previousThreadId: task.threadId,
                threadId: thread.threadId,
                reason: modelChanged
                  ? "model identity changed; prior checkpoint retained"
                  : "empty thread had no persisted turn",
              },
            );
          }
        } else
          thread = await runtime.startThread({
            ...threadOptions,
          });
        const threadProvider = thread.modelProvider ?? selectedProvider ?? null;
        if (threadProvider)
          await this.repo.setSetting(
            `runtime-thread-provider:${taskId}:${thread.threadId}`,
            threadProvider,
          );
        await this.repo.updateTask(taskId, {
          threadId: thread.threadId,
          model: thread.model ?? status.model,
          modelProvider: threadProvider,
        });
        if (interactive) {
          await this.executeConversation(
            taskId,
            runtime,
            thread.threadId,
            strategy,
            status.model,
            threadOptions.planning,
            task.modelSelection,
          );
          return;
        }
        let prompt = researchPrompt(bundle, strategy, message);
        let passed = false;
        for (
          let correction = usage?.nextPass ?? 0;
          correction <= (evaluation?.budget.maxRevisions ?? 3);
          correction++
        ) {
          if (controller.signal.aborted) throw controller.signal.reason;
          const currentRun = this.active.get(taskId);
          if (currentRun) currentRun.nextPass = correction + 1;
          await this.persistBudget(taskId);
          const turn = await this.researchTurn(runtime, {
            threadId: thread.threadId,
            prompt,
            signal: controller.signal,
            onEvent: (event) => this.event(taskId, event),
          });
          if (turn.status === "interrupted") {
            controller.abort(new Error("研究执行已中断"));
            throw controller.signal.reason;
          }
          await this.eventTails.get(taskId);
          await this.repo.updateTask(taskId, { turnId: turn.turnId });
          const programmatic = await this.domain.assess(taskId);
          let independent: Assessment | undefined;
          const current = await this.repo.getBundle(taskId);
          if (current.task.reportMarkdown.trim()) {
            await this.repo.updateTask(taskId, { phase: "独立证据复核" });
            await this.repo.appendEvent(taskId, "phase", {
              phase: "独立证据复核",
              correction,
            });
            independent = await this.reviewAssessment(
              taskId,
              runtime,
              controller.signal,
              status.model,
            );
          }
          passed = programmatic.passed && Boolean(independent?.passed);
          await this.repo.appendEvent(taskId, "assessment", {
            programmatic,
            independent: independent ?? null,
            correction,
            passed,
          });
          if (passed || !needsResearchRepair(programmatic, independent)) break;
          if (correction < (evaluation?.budget.maxRevisions ?? 3)) {
            await this.repo.updateTask(taskId, {
              phase: "根据证据复核改进研究",
            });
            prompt =
              "Revise the existing research using these actual checks. Preserve frozen criteria and consensus. Repair unsupported claims and report citations; gather missing public evidence when useful. Do not invent evidence or change criteria to raise scores. Missing preregistered criteria cannot be repaired retrospectively; do not call criteria_freeze for an already-started legacy study. Repair only actual evidence/report defects and preserve the disclosed limitation. Save the revised report.\n" +
              JSON.stringify({ programmatic, independent });
          }
        }
        const latest = await this.repo.getTask(taskId);
        const finalStatus = latest?.reportMarkdown.trim()
          ? passed
            ? "completed"
            : "completed_with_gaps"
          : "failed";
        await this.repo.withTaskTransaction(taskId, async (tx) => {
          if ((await tx.getTask(taskId))?.status === "cancelled") return;
          controller.signal.throwIfAborted();
          await tx.updateTask(taskId, {
            status: finalStatus,
            phase: passed ? "研究完成" : "研究完成，存在待核查事项",
            error: finalStatus === "failed" ? "未生成可保存的研究报告" : null,
          });
          await tx.appendEvent(taskId, "status", { status: finalStatus });
        });
      })();
    } catch (error) {
      const accessError = modelAccessError(error);
      const latest = await this.repo.getTask(taskId);
      if (latest?.status !== "cancelled") {
        const budgetExhausted =
          Boolean(evaluation) &&
          /预算|上限/.test(messageOf(controller.signal.reason));
        const conversation = await this.conversation.state(taskId);
        const waitingForUser =
          !evaluation &&
          ["awaiting_answers", "awaiting_plan"].includes(conversation.stage);
        const status = waitingForUser
          ? "waiting_user"
          : budgetExhausted
            ? "failed"
            : this.stopping
              ? "queued"
              : controller.signal.aborted ||
                  failureCode(error) === "AGENT_STEP_LIMIT"
                ? "interrupted"
                : accessError ||
                    [
                      "MODEL_OUTPUT_TRUNCATED",
                      "MODEL_CONTEXT_LIMIT",
                      "MODEL_SWITCH_PENDING_OPERATION",
                    ].includes(failureCode(error)) ||
                    /rate.?limit|quota|unauthoriz|authenticat|credit|capacity/i.test(
                      messageOf(error),
                    )
                  ? "waiting_provider"
                  : "failed";
        const activeRun = this.active.get(taskId);
        const recordedRuntimeReason = runtimeReason(
          activeRun?.lastRuntimeError?.details,
        );
        const genericInterruption = /研究执行已中断|执行已中断/.test(
          messageOf(error),
        );
        const budgetError =
          failureCode(controller.signal.reason) === "RESEARCH_BUDGET_EXCEEDED"
            ? controller.signal.reason
            : undefined;
        const failureMessage = budgetError
          ? messageOf(budgetError)
          : activeRun?.noProgress
            ? `运行时连续 5 分钟没有返回事件，研究执行已中止${
                activeRun.currentOperationLabel
                  ? `；最后记录的操作是“${activeRun.currentOperationLabel}”`
                  : ""
              }`
            : genericInterruption && activeRun?.lastRuntimeError
              ? `运行时在“${activeRun.currentOperationLabel ?? activeRun.lastRuntimeError.method}”报告了错误${
                  recordedRuntimeReason ? `：${recordedRuntimeReason}` : ""
                }`
              : (recordedRuntimeReason ?? messageOf(error));
        const failure = ["waiting_user", "queued"].includes(status)
          ? undefined
          : ({
              code: budgetError
                ? "RESEARCH_BUDGET_EXCEEDED"
                : activeRun?.noProgress
                  ? "RUNTIME_NO_PROGRESS"
                  : failureCode(error),
              phase: latest?.phase ?? "研究执行",
              operationId: activeRun?.currentOperationId ?? null,
              operationLabel: activeRun?.currentOperationLabel ?? null,
              lastSuccessfulOperation:
                activeRun?.lastSuccessfulOperation ?? null,
              message: failureMessage,
              retryable: budgetError ? false : retryableFailure(error),
              occurredAt: new Date().toISOString(),
              details: {
                signalReason: messageOf(controller.signal.reason),
                ...(budgetError ? { budget: record(budgetError).details } : {}),
                lastOperation: activeRun?.lastOperationDetails ?? null,
                runtimeError: activeRun?.lastRuntimeError ?? null,
                ...(error instanceof DomainError
                  ? { domainError: boundedValue(error.details) }
                  : {}),
              },
            } satisfies WorkRunFailure);
        if (activeRun && failure) activeRun.failure = failure;
        const updated = await this.updateExecutionState(taskId, {
          status,
          phase:
            status === "queued"
              ? "等待服务恢复后继续"
              : status === "waiting_user"
                ? "等待你确认后继续"
                : status === "waiting_provider"
                  ? "等待模型服务恢复"
                  : "研究执行中断",
          error: ["waiting_user", "queued"].includes(status)
            ? null
            : failureMessage,
          providerRetryAt: accessError?.resetAt ?? null,
        });
        if (updated)
          await this.repo.appendEvent(taskId, "status", {
            status,
            error: failureMessage,
            ...(failure ? { failure } : {}),
          });
      }
    } finally {
      clearTimeout(durationTimer);
      clearInterval(evolutionHeartbeat);
      job.signal.removeEventListener("abort", abort);
      const active = this.active.get(taskId);
      activeAtCleanup = active;
      const cleanup = async (operation: () => Promise<unknown>) => {
        try {
          await operation();
        } catch (error) {
          cleanupError ??= error;
        }
      };
      try {
        // Stop native execution before closing the durable run, so late callbacks
        // cannot append messages to a run already marked as finished.
        await cleanup(() => (active?.runtime ?? runtime).stop());
        if (this.options.modelAccess)
          await cleanup(() =>
            this.options.modelAccess!.trial.budget.release(taskId),
          );
        await cleanup(async () => {
          await this.persistBudget(taskId);
          await this.eventTails.get(taskId);
          await this.budgetTails.get(taskId);
        });
        if (active?.runId)
          await cleanup(async () => {
            const current = await this.repo.getTask(taskId);
            await this.conversation.finishRun(taskId, active.runId!, {
              status:
                current?.status === "waiting_user"
                  ? "waiting_user"
                  : current?.status === "failed"
                    ? "failed"
                    : "interrupted",
              summary: current?.error ?? "执行已中断，已保存的研究可以继续",
              failure: active.failure ?? null,
            });
          });
      } finally {
        this.budgetTails.delete(taskId);
        this.eventTails.delete(taskId);
        this.active.delete(taskId);
      }
    }
    if (cleanupError) throw cleanupError;
    const active = activeAtCleanup;
    if (
      active?.wakeRequested &&
      !this.stopping &&
      (await this.repo.getTask(taskId))?.status !== "cancelled"
    ) {
      const state = await this.conversation.state(taskId);
      if (
        state.messages.some(
          (message) =>
            message.role === "user" &&
            ["received", "queued"].includes(message.status),
        )
      )
        await this.enqueue(taskId);
    }
    await this.onTaskFinished?.(taskId);
  }
}
