import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Assessment, RuntimeStatus } from "@consensus/contracts";
import { type Job, PgBoss } from "pg-boss";
import type { Repository } from "./db/repository.js";
import { ResearchService } from "./domain/index.js";
import { researchPrompt } from "./prompts.js";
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

export class ResearchEngine {
  private readonly boss: PgBoss;
  private readonly domain: ResearchService;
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
    return this.active.get(taskId)?.controller.signal;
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
    const previous = this.eventTails.get(taskId) ?? Promise.resolve();
    const next = previous.then(() => this.persistEvent(taskId, event));
    this.eventTails.set(
      taskId,
      next.catch(() => undefined),
    );
    return next;
  }
  private async persistEvent(taskId: string, event: RuntimeEvent) {
    const params = record(event.params);
    if (event.method === "turn/started") {
      const turn = record(params.turn);
      await this.repo.updateTask(taskId, {
        turnId: typeof turn.id === "string" ? turn.id : null,
      });
    } else if (event.method === "item/agentMessage/delta") {
      await this.repo.appendEvent(taskId, "agent.delta", {
        text: params.delta ?? "",
        itemId: params.itemId ?? "",
      });
    } else if (event.method === "item/completed") {
      const item = record(params.item);
      if (item.type === "agentMessage" && typeof item.text === "string")
        await this.repo.appendEvent(taskId, "message.assistant", {
          text: item.text,
          phase: item.phase ?? null,
          itemId: item.id,
        });
      else if (!["reasoning", "userMessage"].includes(String(item.type)))
        await this.repo.appendEvent(taskId, "tool", {
          name: item.type,
          itemId: item.id,
          status: item.status ?? (item.error ? "failed" : "completed"),
          ...(item.error ? { error: item.error } : {}),
          ...(item.type === "mcpToolCall"
            ? { tool: item.tool, server: item.server }
            : {}),
          ...(item.type === "webSearch"
            ? { query: item.query, action: item.action }
            : {}),
        });
    } else if (event.method === "item/started") {
      const item = record(params.item);
      if (
        !["agentMessage", "reasoning", "userMessage"].includes(
          String(item.type),
        )
      )
        await this.repo.appendEvent(taskId, "tool", {
          name: item.type,
          itemId: item.id,
          status: "running",
        });
    } else if (event.method === "thread/tokenUsage/updated") {
      await this.repo.appendEvent(taskId, "usage", {
        tokenUsage: params.tokenUsage,
      });
    } else if (
      event.method === "error" ||
      event.method.startsWith("runtime/")
    ) {
      await this.repo.appendEvent(taskId, "runtime", {
        method: event.method,
        details: params,
      });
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
    });
    try {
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
        await this.repo.updateTask(taskId, {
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
          phase: "检索与研究",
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
      let thread: Awaited<ReturnType<CodexRuntime["startThread"]>>;
      if (task.threadId) {
        try {
          thread = await runtime.resumeThread(task.threadId, {
            instructions: strategy.instructions,
          });
        } catch (error) {
          if (
            task.turnId ||
            !/no rollout|rollout.*not found/i.test(messageOf(error))
          )
            throw error;
          thread = await runtime.startThread({
            instructions: strategy.instructions,
          });
          await this.repo.appendEvent(taskId, "runtime.thread_recovered", {
            previousThreadId: task.threadId,
            threadId: thread.threadId,
            reason: "empty thread had no persisted turn",
          });
        }
      } else
        thread = await runtime.startThread({
          instructions: strategy.instructions,
        });
      await this.repo.updateTask(taskId, {
        threadId: thread.threadId,
        model: thread.model ?? status.model,
      });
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
          await this.repo.updateTask(taskId, { phase: "根据证据复核改进研究" });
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
    } catch (error) {
      const latest = await this.repo.getTask(taskId);
      if (latest?.status !== "cancelled") {
        const budgetExhausted = /固定对照评测/.test(
          messageOf(controller.signal.reason),
        );
        const status = budgetExhausted
          ? "failed"
          : this.stopping || controller.signal.aborted
            ? "interrupted"
            : /rate.?limit|quota|unauthoriz|authenticat|credit|capacity/i.test(
                  messageOf(error),
                )
              ? "waiting_provider"
              : "failed";
        await this.repo.updateTask(taskId, {
          status,
          phase:
            status === "waiting_provider" ? "等待模型服务恢复" : "研究执行中断",
          error: messageOf(error),
        });
        await this.repo.appendEvent(taskId, "status", {
          status,
          error: messageOf(error),
        });
      }
    } finally {
      job.signal.removeEventListener("abort", abort);
      await runtime.stop();
      await this.eventTails.get(taskId);
      await this.budgetTails.get(taskId);
      this.budgetTails.delete(taskId);
      this.eventTails.delete(taskId);
      this.active.delete(taskId);
      await this.onTaskFinished?.(taskId);
    }
  }
}
