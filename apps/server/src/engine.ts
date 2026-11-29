import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type {
  Assessment,
  ConversationState,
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
import { conversationPrompt, researchPrompt } from "./prompts.js";
import { CodexRuntime, type RuntimeEvent } from "./runtime/index.js";
import { taskToken } from "./tools.js";

export interface EngineOptions {
  databaseUrl: string;
  dataDir: string;
  executable: string;
  origin: string;
  secret: string;
  model?: string;
  concurrency: number;
}
interface ResearchJob {
  taskId: string;
  message?: string;
}
interface ActiveResearch {
  controller: AbortController;
  runtime: CodexRuntime;
  jobId: string;
  budget?: { maxToolCalls: number; maxTokens: number; maxRevisions: number };
  toolCalls: number;
  tokens: Map<string, number>;
  nextPass: number;
  turnController?: AbortController;
  priorityInterrupt: boolean;
  waitingForUser: boolean;
  wakeRequested: boolean;
  runId?: string;
  review?: boolean;
  currentOperationId?: string;
  currentOperationLabel?: string;
  lastSuccessfulOperation?: string;
  failure?: WorkRunFailure;
}
interface ConversationExecution {
  phase: "research" | "review" | "complete";
  correction: number;
  repairPrompt?: string;
  finalStatus?: "completed" | "completed_with_gaps" | "failed";
}
interface ExecutionUsage {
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
  return /timeout|timed out|no progress|abort|interrupt|cancel|connect|socket|transport|network|stream|rate.?limit|capacity|provider/i.test(
    messageOf(error),
  );
}

export class ResearchEngine {
  private readonly boss: PgBoss;
  private readonly domain: ResearchService;
  private readonly conversation: ConversationService;
  private readonly active = new Map<string, ActiveResearch>();
  private control: CodexRuntime | undefined;
  private stopping = false;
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
      if (task.status === "queued") {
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
  }
  async stop() {
    this.stopping = true;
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
  async runtimeStatus(): Promise<RuntimeStatus> {
    try {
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
    return (await this.controlRuntime()).accountLogin();
  }
  private async controlRuntime() {
    if (!this.control) this.control = this.runtime();
    await this.control.start();
    return this.control;
  }
  private runtime(taskId?: string, model?: string) {
    return new CodexRuntime({
      executable: this.options.executable,
      dataDir: join(this.options.dataDir, "runtime", "state"),
      cwd: join(this.options.dataDir, "runs", taskId ?? "control"),
      model: model ?? this.options.model,
      ...(taskId
        ? { onEvent: (event: RuntimeEvent) => this.accountUsage(taskId, event) }
        : {}),
      ...(taskId
        ? {
            mcp: {
              url: this.options.origin + "/mcp/" + taskId,
              bearerToken: taskToken(this.options.secret, taskId),
            },
          }
        : {}),
    });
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
    if (!this.active.has(taskId))
      await this.repo.updateTask(taskId, {
        status: "queued",
        phase: "等待研究",
        error: null,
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
    await this.repo.withTaskTransaction(taskId, async (tx) => {
      await tx.updateTask(taskId, { status: "cancelled", phase: "研究已取消" });
    });
    this.active
      .get(taskId)
      ?.controller.abort(new Error("User cancelled research"));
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
      toolCalls: run.toolCalls,
      tokens: Object.fromEntries(run.tokens),
      nextPass: run.nextPass,
    };
    const previous = this.budgetTails.get(taskId) ?? Promise.resolve();
    const next = previous.then(() =>
      this.repo.setSetting("execution-usage:" + taskId, snapshot),
    );
    this.budgetTails.set(
      taskId,
      next.catch((error) => {
        run.controller.abort(
          new Error("固定对照评测的用量记录无法保存：" + messageOf(error)),
        );
      }),
    );
    return next;
  }
  private accountUsage(taskId: string, event: RuntimeEvent) {
    const run = this.active.get(taskId);
    if (!run?.budget) return;
    const params = record(event.params);
    if (
      event.method === "item/started" &&
      ["webSearch", "mcpToolCall"].includes(String(record(params.item).type))
    )
      run.toolCalls++;
    if (event.method === "thread/tokenUsage/updated") {
      const total = record(record(params.tokenUsage).total).totalTokens;
      if (typeof total === "number")
        run.tokens.set(
          String(params.threadId),
          Math.max(run.tokens.get(String(params.threadId)) ?? 0, total),
        );
    }
    const tokens = [...run.tokens.values()].reduce((a, b) => a + b, 0);
    if (
      run.toolCalls > run.budget.maxToolCalls ||
      tokens > run.budget.maxTokens
    )
      run.controller.abort(new Error("固定对照评测的工具或令牌预算已用完"));
    return this.persistBudget(taskId);
  }
  private event(taskId: string, event: RuntimeEvent) {
    const active = this.active.get(taskId);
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

  private async executeConversation(
    taskId: string,
    runtime: CodexRuntime,
    authorThreadId: string,
    strategy: StrategyVersion,
    model: string | null,
    initialPlanning: boolean,
  ) {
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
    let planningAttempts = 0;
    let passed = false;
    for (;;) {
      active.controller.signal.throwIfAborted();
      active.wakeRequested = false;
      active.priorityInterrupt = false;
      active.waitingForUser = false;
      state = await this.conversation.state(taskId);
      const pending = this.pendingMessages(state);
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
        const prompt =
          kind === "research"
            ? (execution.repairPrompt ??
              researchPrompt(
                bundle,
                strategy,
                `Approved research plan and clarified requirements: ${JSON.stringify({ plan: state.plans.find((plan) => plan.id === state.latestPlanId), answers: state.questions.filter((question) => question.status === "answered").map((question) => ({ questions: question.questions, answers: question.answers })) })}`,
              ))
            : conversationPrompt(bundle, state, kind, pending);
        const turn = await this.conversationTurn(taskId, (signal) =>
          runtime.runTurn({
            threadId: authorThreadId,
            prompt,
            signal,
            onEvent: (event) => this.event(taskId, event),
          }),
        );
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
        const after = await this.conversation.state(taskId);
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
        if (kind === "clarification" || kind === "planning") {
          planningAttempts++;
          if (!waiting && planningAttempts >= 3)
            throw new Error(
              "助手未能提交需要回答的问题或可确认的研究计划，请重新发送需求",
            );
        }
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
    const runtime = this.runtime(
      taskId,
      evaluation?.model ?? task.model ?? undefined,
    );
    const usage = evaluation
      ? await this.repo.getSetting<ExecutionUsage>("execution-usage:" + taskId)
      : null;
    this.active.set(taskId, {
      controller,
      runtime,
      jobId: job.id,
      budget: evaluation?.budget,
      toolCalls: usage?.toolCalls ?? 0,
      tokens: new Map(Object.entries(usage?.tokens ?? {})),
      nextPass: usage?.nextPass ?? 0,
      priorityInterrupt: false,
      waitingForUser: false,
      wakeRequested: false,
    });
    let cleanupError: unknown;
    let activeAtCleanup: ActiveResearch | undefined;
    try {
      await (async () => {
        if (
          evaluation &&
          usage &&
          (usage.nextPass > evaluation.budget.maxRevisions ||
            usage.toolCalls >= evaluation.budget.maxToolCalls ||
            Object.values(usage.tokens).reduce((a, b) => a + b, 0) >=
              evaluation.budget.maxTokens)
        ) {
          controller.abort(
            new Error("固定对照评测的总预算已用完，恢复执行不能重置预算"),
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
        let thread: Awaited<ReturnType<CodexRuntime["startThread"]>>;
        if (task.threadId) {
          try {
            thread = await runtime.resumeThread(task.threadId, {
              ...threadOptions,
            });
          } catch (error) {
            if (
              task.turnId ||
              !/no rollout|rollout.*not found/i.test(messageOf(error))
            )
              throw error;
            thread = await runtime.startThread({
              ...threadOptions,
            });
            await this.repo.appendEvent(taskId, "runtime.thread_recovered", {
              previousThreadId: task.threadId,
              threadId: thread.threadId,
              reason: "empty thread had no persisted turn",
            });
          }
        } else
          thread = await runtime.startThread({
            ...threadOptions,
          });
        await this.repo.updateTask(taskId, {
          threadId: thread.threadId,
          model: thread.model ?? status.model,
        });
        if (interactive) {
          await this.executeConversation(
            taskId,
            runtime,
            thread.threadId,
            strategy,
            status.model,
            threadOptions.planning,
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
          const turn = await runtime.runTurn({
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
      const latest = await this.repo.getTask(taskId);
      if (latest?.status !== "cancelled") {
        const budgetExhausted = /固定对照评测/.test(
          messageOf(controller.signal.reason),
        );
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
              : controller.signal.aborted
                ? "interrupted"
                : /rate.?limit|quota|unauthoriz|authenticat|credit|capacity/i.test(
                      messageOf(error),
                    )
                  ? "waiting_provider"
                  : "failed";
        const activeRun = this.active.get(taskId);
        const failure = ["waiting_user", "queued"].includes(status)
          ? undefined
          : ({
              code: failureCode(error),
              phase: latest?.phase ?? "研究执行",
              operationId: activeRun?.currentOperationId ?? null,
              operationLabel: activeRun?.currentOperationLabel ?? null,
              lastSuccessfulOperation:
                activeRun?.lastSuccessfulOperation ?? null,
              message: messageOf(error),
              retryable: retryableFailure(error),
              occurredAt: new Date().toISOString(),
              details: {
                signalReason: messageOf(controller.signal.reason),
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
            : messageOf(error),
        });
        if (updated)
          await this.repo.appendEvent(taskId, "status", {
            status,
            error: messageOf(error),
            ...(failure ? { failure } : {}),
          });
      }
    } finally {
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
        await cleanup(() => runtime.stop());
        await cleanup(async () => {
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
