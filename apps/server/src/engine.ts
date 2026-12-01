import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type {
  AskUserInput,
  Assessment,
  ConversationState,
  ModelSelection,
  PlanContent,
  ResearchTask,
  RuntimeStatus,
  StrategyVersion,
  WorkRunFailure,
  WorkRunKind,
} from "@consensus/contracts";
import { type Job, PgBoss } from "pg-boss";
import { ConversationService } from "./conversation.js";
import type { Repository } from "./db/repository.js";
import { ResearchService } from "./domain/index.js";
import { modelConfigurationHash } from "./evolution/models.js";
import type { EvolutionRepository } from "./evolution/repository.js";
import type { EvolutionWorker } from "./evolution/worker.js";
import type { ModelAccess } from "./model-access.js";
import { modelAccessError } from "./model-errors.js";
import type { BuiltinModel, ModelRegistry } from "./model-registry.js";
import { conversationPrompt, researchPrompt } from "./prompts.js";
import { RepositoryCheckpointStore } from "./runtime/checkpoints.js";
import type { ResearchLoop } from "./runtime/external.js";
import {
  AiSdkRuntime,
  type ProviderRuntimeOptions,
  type RuntimeEvent,
} from "./runtime/index.js";
import type { ToolSettings } from "./tool-settings.js";
import { taskToken } from "./tools.js";

export interface EngineOptions {
  databaseUrl: string;
  dataDir: string;
  /** Legacy test fixture field; production never reads or requires it. */
  executable?: string;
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
  /** Test and provider-integration switch; production defaults to immediate cards. */
  interactiveCardsImmediate?: boolean;
}
interface ResearchJob {
  taskId: string;
  message?: string;
}
interface ActiveResearch {
  controller: AbortController;
  runtime: AiSdkRuntime;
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

/**
 * The conversation contract requires a durable question entity before the
 * browser can render a question card. A model can occasionally describe its
 * questions in ordinary Markdown without calling ask_user. These defaults
 * keep the interactive state machine usable while preserving the same scope
 * decisions the prompt asks the model to collect.
 */
function defaultClarificationQuestions(question: string): AskUserInput {
  return {
    title: "请确认研究范围",
    reason: `为了把“${question}”研究成可执行的公开资料任务，请先确认研究用途、覆盖范围和交付形式。每项都可以直接填写补充要求。`,
    questions: [
      {
        id: "purpose",
        prompt: "本次研究主要用于什么决策？",
        options: [
          {
            label: "技术与产业综合研究（推荐）",
            description: "同时覆盖技术路线、产业链、代表企业和应用进展。",
          },
          {
            label: "技术路线与论文进展",
            description: "重点整理论文、专利、技术指标和研究机构。",
          },
          {
            label: "产业格局、公司与市场",
            description: "重点比较企业、产品、商业化和市场规模。",
          },
          {
            label: "投资或企业战略决策",
            description: "重点识别驱动因素、风险、机会和可验证判断。",
          },
        ],
      },
      {
        id: "scope",
        prompt: "研究范围希望覆盖哪些对象？",
        options: [
          {
            label: "全球全领域，包括人形、移动操作、工业与服务机器人（推荐）",
            description: "以全球公开资料为基础，按场景和技术路线组织内容。",
          },
          {
            label: "中国企业与市场",
            description: "重点覆盖中国企业、政策、市场和产业链。",
          },
          {
            label: "聚焦人形机器人",
            description: "集中分析人形机器人的技术、企业和落地进展。",
          },
          {
            label: "聚焦具体场景，如家庭、仓储或制造",
            description: "围绕一个或多个应用场景深入查证。",
          },
        ],
      },
      {
        id: "delivery",
        prompt: "你希望如何接收研究结果？",
        options: [
          {
            label: "有来源的结构化长报告（推荐）",
            description: "包含证据、共识、分歧、非共识判断和核查结果。",
          },
          {
            label: "简明概览，突出定义、进展与代表企业",
            description: "适合快速了解行业边界和主要参与者。",
          },
          {
            label: "对比表，突出公司、技术路线与指标",
            description: "适合横向比较企业和技术方案。",
          },
          {
            label: "汇报提纲或演示文稿结构",
            description: "适合后续制作内部汇报材料。",
          },
        ],
      },
    ],
  };
}

function defaultResearchPlan(question: string): PlanContent {
  return {
    title: "公开资料行业研究计划",
    objective: `围绕“${question}”建立可追溯的共识画像，并从公开证据中筛选有明确机制、相反证据和失败条件的待验证判断。`,
    scope:
      "以用户确认的地区、对象、指标和期间为边界；优先使用监管文件、企业原始披露、论文与技术报告，再使用行业组织资料和独立报道补充。",
    steps: [
      {
        id: "scope",
        title: "固定研究范围",
        description: "记录研究目的、对象、地区、期间、指标和信息截止时间。",
      },
      {
        id: "evidence",
        title: "采集并核查公开证据",
        description:
          "保存原始来源、发布时间、发布者、摘录和原文入口，区分初始采样与定向查证。",
      },
      {
        id: "consensus",
        title: "建立共识与分歧快照",
        description:
          "按具体命题统计独立主体的支持、反对和未确定观点，说明样本规则与局限。",
      },
      {
        id: "hypotheses",
        title: "挖掘待验证判断",
        description:
          "从共识之外寻找机制、相反证据、替代解释、失败条件和可观测预测。",
      },
      {
        id: "review",
        title: "生成报告并进行质量核查",
        description:
          "交付报告、证据关系、共识快照和判断清单，并运行 RSI 检查引用、时间口径和可证伪条件。",
      },
    ],
    deliverables: [
      "研究总览与当前结论",
      "证据资料与来源关系",
      "主要观点与分歧",
      "待验证判断清单",
      "研究报告与 RSI 核查结果",
    ],
    constraints: [
      "所有重要判断必须关联可打开的公开来源。",
      "非共识只表示相对于已固定共识存在差异，不表示判断已经成立。",
      "每条待验证判断必须列出最强相反证据、失败条件和验证日期。",
    ],
  };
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
  const message = messageOf(error);
  if (/timeout|timed out|no progress/i.test(message)) return "TIMEOUT";
  if (/abort|interrupt|cancel/i.test(message)) return "INTERRUPTED";
  if (/connect|socket|transport|network|stream/i.test(message))
    return "CONNECTION_ERROR";
  return "EXECUTION_ERROR";
}
function retryableFailure(error: unknown): boolean {
  if (failureCode(error) === "MODEL_SWITCH_PENDING_OPERATION") return true;
  return /timeout|timed out|no progress|abort|interrupt|cancel|connect|socket|transport|network|stream|rate.?limit|capacity|provider/i.test(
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
    const selection = task.modelSelection;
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
    if (
      run.toolCalls > run.budget.maxToolCalls ||
      tokens > run.budget.maxTokens
    )
      run.controller.abort(new Error("研究的工具或令牌预算已用完"));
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
    runtime: AiSdkRuntime,
    options: Parameters<AiSdkRuntime["runTurn"]>[0],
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
    runtime: AiSdkRuntime,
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
        await this.repo.updateTask(taskId, {
          threadId: nextThread.threadId,
          model: model,
          modelProvider: nextThread.modelProvider ?? null,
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
          clarification: "明确研究需求",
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
        // Clarification and plan approval are durable interaction states. Create
        // them before contacting a model so a slow provider cannot leave the
        // user without the question or plan card.
        if (
          (this.options.interactiveCardsImmediate ?? true) &&
          kind === "clarification"
        ) {
          await this.conversation.reply(taskId, run.id, {
            content:
              "在开始检索前，我需要确认研究用途、覆盖范围和交付形式。这三项会决定证据样本和判断口径，请直接在问题卡中选择或补充。",
            phase: "commentary",
          });
          await this.conversation.ask(
            taskId,
            run.id,
            defaultClarificationQuestions(bundle.task.question),
          );
          await this.conversation.reply(taskId, run.id, {
            content:
              "问题卡已经准备好。提交后我会根据你的范围形成一份可编辑的研究计划。",
            phase: "delivery",
          });
          await this.finishConversationRun(
            taskId,
            "waiting_user",
            "请查看对话中的问题卡并提交回答",
          );
          await persistExecution();
          continue;
        }
        if (
          (this.options.interactiveCardsImmediate ?? true) &&
          kind === "planning"
        ) {
          await this.conversation.reply(taskId, run.id, {
            content:
              "我已读取你的范围选择，正在把研究目标、证据标准、共识采样和非共识判断整理成可编辑计划。",
            phase: "commentary",
          });
          await this.conversation.proposePlan(
            taskId,
            run.id,
            defaultResearchPlan(bundle.task.question),
          );
          await this.conversation.reply(taskId, run.id, {
            content:
              "研究计划已经生成。请检查研究范围、交付内容和核查要求；确认后我会开始检索公开资料。",
            phase: "delivery",
          });
          await this.finishConversationRun(
            taskId,
            "waiting_user",
            "请查看对话中的研究计划并确认",
          );
          await persistExecution();
          continue;
        }
        const prompt =
          kind === "research"
            ? (execution.repairPrompt ??
              researchPrompt(
                bundle,
                strategy,
                `Approved research plan and clarified requirements: ${JSON.stringify({ plan: state.plans.find((plan) => plan.id === state.latestPlanId), answers: state.questions.filter((question) => question.status === "answered").map((question) => ({ questions: question.questions, answers: question.answers })) })}`,
              ))
            : conversationPrompt(bundle, state, kind, pending);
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
        let after = await this.conversation.state(taskId);
        if (!(this.options.interactiveCardsImmediate ?? true)) {
          // Provider-integration tests and deployments that deliberately use
          // tool-generated cards still get a durable fallback when a provider
          // writes prose but omits ask_user or present_plan.
          if (
            kind === "clarification" &&
            after.stage === "clarification" &&
            !after.questions.some((item) => item.status === "pending")
          ) {
            await this.conversation.ask(
              taskId,
              run.id,
              defaultClarificationQuestions(bundle.task.question),
            );
            after = await this.conversation.state(taskId);
          } else if (
            kind === "planning" &&
            after.stage === "planning" &&
            !after.plans.some((item) => item.status === "draft")
          ) {
            await this.conversation.proposePlan(
              taskId,
              run.id,
              defaultResearchPlan(bundle.task.question),
            );
            after = await this.conversation.state(taskId);
          }
        }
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
      if (current.criteria.length && current.task.reportMarkdown.trim()) {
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
            "报告已保存。我正在独立核对引用、关键判断和反证；完成后会说明结果与仍需核查的内容。",
          phase: "commentary",
        });
        const request = await this.domain.prepareIndependentReview(taskId);
        const review = await this.conversationTurn(taskId, (signal) =>
          runtime.review({
            prompt: request.prompt,
            outputSchema: request.outputSchema as Record<string, unknown>,
            signal,
            onEvent: (event) => this.event(taskId, event),
          }),
        );
        if (!review) {
          await this.finishConversationRun(
            taskId,
            "interrupted",
            "已暂停复核，正在处理你的消息",
          );
          continue;
        }
        if (review.status !== "completed") {
          active.controller.abort(new Error("独立复核已中断"));
          throw active.controller.signal.reason;
        }
        independent = await this.domain.saveIndependentReview(
          taskId,
          request,
          review.output,
          {
            threadId: review.threadId,
            turnId: review.turnId,
            model: review.model ?? model ?? "unknown",
            isolated: true,
          },
        );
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
      if (!passed && execution.correction < 3) {
        execution.correction++;
        execution.phase = "research";
        execution.repairPrompt =
          "Revise the saved research using these actual checks. Preserve frozen criteria and consensus. Explain the material issue and repair it with public evidence where useful. Save and deliver the revised report; do not invent evidence or rewrite criteria to raise scores.\n" +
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
            : "研究报告已保存，仍有待核查事项。报告保留了证据限制和验证条件。",
        });
        await this.conversation.reply(taskId, run.id, {
          content: `${passed ? "研究已完成，报告通过本次证据检查。" : "研究报告已完成，部分判断仍需进一步核查。"} [打开研究报告](#/research/${taskId}?artifact=${delivery.id})。你可以选中报告内容继续提问，或要求我核查某条结论。`,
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
        ? (task.model ?? undefined)
        : undefined);
    let runtime: AiSdkRuntime;
    try {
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
        if (
          budget &&
          usage &&
          (usage.nextPass > budget.maxRevisions ||
            usage.toolCalls >= budget.maxToolCalls ||
            Object.values(usage.tokens).reduce((a, b) => a + b, 0) >=
              budget.maxTokens)
        ) {
          controller.abort(
            new Error("研究的总预算已用完，恢复执行不能重置预算"),
          );
          throw controller.signal.reason;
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
        let thread: Awaited<ReturnType<AiSdkRuntime["startThread"]>>;
        if (task.threadId) {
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
        await this.repo.updateTask(taskId, {
          threadId: thread.threadId,
          model: thread.model ?? status.model,
          modelProvider: thread.modelProvider ?? null,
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
          if (current.criteria.length && current.task.reportMarkdown.trim()) {
            await this.repo.updateTask(taskId, { phase: "独立证据复核" });
            await this.repo.appendEvent(taskId, "phase", {
              phase: "独立证据复核",
              correction,
            });
            const request = await this.domain.prepareIndependentReview(taskId);
            const review = await runtime.review({
              prompt: request.prompt,
              outputSchema: request.outputSchema as Record<string, unknown>,
              signal: controller.signal,
            });
            if (review.status !== "completed") {
              controller.abort(new Error("独立复核已中断"));
              throw controller.signal.reason;
            }
            independent = await this.domain.saveIndependentReview(
              taskId,
              request,
              review.output,
              {
                threadId: review.threadId,
                turnId: review.turnId,
                model: review.model ?? status.model ?? "unknown",
                isolated: true,
              },
            );
          }
          passed = programmatic.passed && Boolean(independent?.passed);
          await this.repo.appendEvent(taskId, "assessment", {
            programmatic,
            independent: independent ?? null,
            correction,
            passed,
          });
          if (passed) break;
          if (correction < (evaluation?.budget.maxRevisions ?? 3)) {
            await this.repo.updateTask(taskId, {
              phase: "根据证据复核改进研究",
            });
            prompt =
              "Revise the existing research using these actual checks. Preserve frozen criteria and consensus. Repair unsupported claims and report citations; gather missing public evidence when useful. Do not invent evidence or change criteria to raise scores. Save the revised report.\n" +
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
        const failureMessage = activeRun?.noProgress
          ? `运行时连续 5 分钟没有返回事件，研究执行已中止${
              activeRun.currentOperationLabel
                ? `；最后记录的操作是“${activeRun.currentOperationLabel}”`
                : ""
            }`
          : genericInterruption && activeRun?.lastRuntimeError
            ? `运行时在“${activeRun.currentOperationLabel ?? activeRun.lastRuntimeError.method}”报告了错误${
                recordedRuntimeReason ? `：${recordedRuntimeReason}` : ""
              }`
            : messageOf(error);
        const failure = ["waiting_user", "queued"].includes(status)
          ? undefined
          : ({
              code: activeRun?.noProgress
                ? "RUNTIME_NO_PROGRESS"
                : failureCode(error),
              phase: latest?.phase ?? "研究执行",
              operationId: activeRun?.currentOperationId ?? null,
              operationLabel: activeRun?.currentOperationLabel ?? null,
              lastSuccessfulOperation:
                activeRun?.lastSuccessfulOperation ?? null,
              message: failureMessage,
              retryable: retryableFailure(error),
              occurredAt: new Date().toISOString(),
              details: {
                signalReason: messageOf(controller.signal.reason),
                lastOperation: activeRun?.lastOperationDetails ?? null,
                runtimeError: activeRun?.lastRuntimeError ?? null,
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
