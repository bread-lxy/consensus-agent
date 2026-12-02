import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import {
  AgentArtifact,
  type AgentRevision,
  type EvolutionRun,
  type EvolutionUsage,
  type ImprovementExperience,
} from "@consensus/contracts";
import { asSchema, generateText, type ModelMessage } from "ai";
import { z } from "zod";
import type { ResearchEngine } from "../engine.js";
import type {
  ResearchLoop,
  ResearchLoopContext,
  ResearchLoopResult,
} from "../runtime/external.js";
import {
  createModel,
  effectiveOutputTokens,
} from "../runtime/model-factory.js";
import { modelConfigurationHash } from "./models.js";
import type { EvolutionRepository } from "./repository.js";

const exec = promisify(execFile);
const modelRequest = z.object({
  messages: z
    .array(
      z.object({
        role: z.enum(["system", "user", "assistant"]),
        content: z.string().max(600000),
      }),
    )
    .min(1)
    .max(500),
  maxTokens: z.number().int().positive().optional(),
});
const toolRequest = z.object({
  name: z.string(),
  arguments: z.record(z.unknown()),
});
const usageSchema = z.object({
  modelRequests: z.number().int().nonnegative(),
  tokens: z.number().int().nonnegative(),
  toolCalls: z.number().int().nonnegative(),
});
const successSchema = z
  .object({
    status: z.literal("ok"),
    prediction: z.unknown().optional(),
    artifacts: z.array(AgentArtifact).optional(),
    rationale: z.string().optional(),
    upstreamCommit: z.string(),
    usage: usageSchema.optional(),
  })
  .passthrough();
const resultSchema = z.discriminatedUnion("status", [
  successSchema,
  z
    .object({
      status: z.literal("error"),
      error: z
        .union([
          z.string(),
          z.object({ code: z.string().optional(), message: z.string() }),
        ])
        .optional(),
      usage: usageSchema.optional(),
    })
    .passthrough(),
]);
type WorkerResult = z.infer<typeof successSchema>;
type Handler = (
  method: string,
  params: unknown,
  id: string,
  signal: AbortSignal,
) => Promise<unknown>;

export interface ProposalInput {
  run: EvolutionRun;
  parent: AgentRevision;
  meta: AgentRevision;
  experiences: ImprovementExperience[];
  developmentFeedback: unknown;
  signal?: AbortSignal;
  invocationId?: string;
}
export interface ProposalResult {
  name: string;
  rationale: string;
  instructions: string;
  artifacts: AgentRevision["artifacts"];
  usage: EvolutionUsage;
}
export class EvolutionWorker {
  readonly image: string;
  private availabilityError: string | null = null;
  constructor(
    private readonly options: {
      store: EvolutionRepository;
      engine: ResearchEngine;
      image?: string;
    },
  ) {
    this.image =
      options.image ??
      process.env.EVOLUTION_IMAGE ??
      "consensus-hyperagents:59a68f672dfb";
  }
  async status() {
    try {
      await exec(
        "docker",
        ["image", "inspect", this.image, "--format", "{{.Id}}"],
        { timeout: 10000, windowsHide: true, maxBuffer: 100000 },
      );
      this.availabilityError = null;
      return { available: true, message: "自进化服务已就绪。" };
    } catch (error) {
      const diagnostic = error instanceof Error ? error.message : String(error);
      if (diagnostic !== this.availabilityError) {
        console.warn("Evolution worker unavailable:", diagnostic);
        this.availabilityError = diagnostic;
      }
      return {
        available: false,
        message: "当前工作区暂时无法执行自进化实验。",
      };
    }
  }
  private async container(
    input: Record<string, unknown>,
    handler: Handler,
    signal?: AbortSignal,
    timeoutMs = 600000,
  ): Promise<WorkerResult> {
    signal?.throwIfAborted();
    const limits = z
      .object({
        modelRequests: z.number().int().positive().max(100000),
        toolCalls: z.number().int().positive().max(1000000),
      })
      .parse(input.limits);
    if (input.mode !== "meta" && input.mode !== "task")
      throw new Error("隔离运行模式无效");
    const counters = { modelRequests: 0, toolCalls: 0 };
    const seenRequests = new Set<string>();
    const controller = new AbortController();
    const name = "consensus-rsi-" + randomUUID();
    const process = spawn(
      "docker",
      [
        "run",
        "--rm",
        "-i",
        "--name",
        name,
        "--network",
        "none",
        "--read-only",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--pids-limit",
        "128",
        "--memory",
        "1g",
        "--cpus",
        "2",
        "--user",
        "65532:65532",
        "--tmpfs",
        "/candidate:rw,nosuid,nodev,size=16m,uid=65532,gid=65532",
        "--tmpfs",
        "/output:rw,nosuid,nodev,size=32m,uid=65532,gid=65532",
        "--tmpfs",
        "/tmp:rw,nosuid,nodev,size=64m,uid=65532,gid=65532",
        this.image,
      ],
      { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
    );
    let stderr = "",
      bytes = 0,
      closed = false,
      succeeded = false;
    let result: z.infer<typeof resultSchema> | undefined;
    let cleanup: Promise<unknown> | undefined;
    const stopped = new Promise<void>((resolve, reject) => {
      process.once("error", reject);
      process.once("close", (code) => {
        closed = true;
        if (code === 0) resolve();
        else reject(new Error("隔离演化运行失败：" + stderr.slice(-4000)));
      });
    });
    void stopped.catch(() => undefined);
    const kill = () => {
      if (cleanup) return cleanup;
      cleanup = exec("docker", ["rm", "-f", name], {
        windowsHide: true,
        timeout: 15000,
      }).catch(() => undefined);
      if (!closed) process.kill();
      return cleanup;
    };
    const abort = () =>
      controller.abort(signal?.reason ?? new Error("隔离执行已取消"));
    const onAbort = () => {
      void kill();
    };
    controller.signal.addEventListener("abort", onAbort, { once: true });
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    const timer = setTimeout(
      () => controller.abort(new Error("隔离执行达到时间上限")),
      timeoutMs,
    );
    timer.unref();
    process.stderr.on("data", (chunk) => {
      stderr = (stderr + String(chunk)).slice(-8000);
    });
    process.stdout.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > 32 * 1024 * 1024)
        controller.abort(new Error("隔离运行器输出超过限制"));
    });
    // Handle transport failures even while a model request is outstanding.
    process.stdin.on("error", (error) => controller.abort(error));
    const lines = createInterface({
      input: process.stdout,
      crlfDelay: Infinity,
    });
    const output = lines[Symbol.asyncIterator]();
    const write = async (packet: unknown) => {
      controller.signal.throwIfAborted();
      if (process.stdin.destroyed || process.stdin.writableEnded)
        throw new Error("隔离运行器连接已关闭");
      await new Promise<void>((resolve, reject) => {
        process.stdin.write(JSON.stringify(packet) + "\n", (error) =>
          error ? reject(error) : resolve(),
        );
      });
    };
    try {
      await write(input);
      for await (const line of output) {
        controller.signal.throwIfAborted();
        if (Buffer.byteLength(line) > 4 * 1024 * 1024)
          throw new Error("隔离运行器输出超过限制");
        const packet = JSON.parse(line) as {
          jsonrpc?: string;
          id?: string | number;
          method?: string;
          params?: unknown;
        };
        if (packet.jsonrpc !== "2.0") throw new Error("隔离运行器协议无效");
        if (result) throw new Error("隔离运行器在结束结果后继续发送请求");
        if (packet.method === "worker.result") {
          result = resultSchema.parse(packet.params);
          continue;
        }
        if (
          packet.id === undefined ||
          !["model.complete", "research.tool", "tool.admit"].includes(
            packet.method ?? "",
          )
        )
          throw new Error("隔离运行器请求了未授权操作");
        const id = String(packet.id);
        if (seenRequests.has(id)) throw new Error("隔离运行器重复使用请求编号");
        seenRequests.add(id);
        if (packet.method === "model.complete") {
          if (++counters.modelRequests > limits.modelRequests)
            throw new Error("隔离运行器达到宿主模型请求上限");
        } else {
          if (
            (input.mode === "task" && packet.method !== "research.tool") ||
            (input.mode === "meta" && packet.method !== "tool.admit")
          )
            throw new Error("当前 Agent 无权请求此类工具");
          if (++counters.toolCalls > limits.toolCalls)
            throw new Error("隔离运行器达到宿主工具调用上限");
        }
        const response = await handler(
          packet.method!,
          packet.params,
          id,
          controller.signal,
        );
        await write({ jsonrpc: "2.0", id: packet.id, result: response });
      }
      await stopped;
      controller.signal.throwIfAborted();
      if (!result) throw new Error("隔离运行器没有返回结果");
      if (result.status === "error") {
        const detail =
          typeof result.error === "string"
            ? result.error
            : result.error?.message;
        throw new Error(detail ?? "隔离运行器执行失败");
      }
      succeeded = true;
      return result;
    } catch (error) {
      controller.signal.throwIfAborted();
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (!succeeded) controller.abort(new Error("隔离执行已结束"));
      if (!succeeded || !closed) await kill();
      controller.signal.removeEventListener("abort", onAbort);
      lines.close();
    }
  }

  async propose(input: ProposalInput): Promise<ProposalResult> {
    const { store, engine } = this.options;
    const key =
      "evolution-proposal:" +
      input.run.id +
      ":" +
      (input.invocationId ??
        [
          input.run.phase,
          input.run.generation,
          input.run.candidates.length,
          input.parent.id,
          input.meta.id,
        ].join(":"));
    const saved = await store.repo.getSetting<ProposalResult>(key);
    if (saved) return saved;
    const { connection } = await engine.strategyModel(input.run.ownerId);
    if (
      modelConfigurationHash(connection) !==
      input.run.models.improver.configurationHash
    )
      throw new Error("改进模型配置已变化，实验已暂停");
    const currentRun = await store.getRun(input.run.ownerId, input.run.id);
    if (!currentRun || !["running", "queued"].includes(currentRun.status))
      throw new Error("演化实验当前不能执行改进");
    const remainingRequests =
      currentRun.budget.maxModelRequests - currentRun.usage.modelRequests;
    const remainingTools =
      currentRun.budget.maxToolCalls - currentRun.usage.toolCalls;
    const remainingMs =
      currentRun.budget.maxWallTimeMinutes * 60000 - currentRun.usage.elapsedMs;
    // Every proposer in this episode receives the same cap, including both meta-evaluation arms.
    // Never silently shrink a later arm because earlier work consumed the shared budget.
    const proposalCount =
      currentRun.budget.maxGenerations *
        currentRun.budget.candidatesPerGeneration +
      (currentRun.mode === "recursive" ? 2 : 0);
    const limits = {
      modelRequests: Math.max(
        1,
        Math.min(
          40,
          Math.floor(currentRun.budget.maxModelRequests / proposalCount),
        ),
      ),
      toolCalls: Math.max(
        1,
        Math.min(
          100,
          Math.floor(currentRun.budget.maxToolCalls / proposalCount),
        ),
      ),
      tokens: Math.max(
        16,
        Math.floor(currentRun.budget.maxTokens / proposalCount),
      ),
      elapsedMs: Math.max(
        1,
        Math.min(
          1800000,
          Math.floor(
            (currentRun.budget.maxWallTimeMinutes * 60000) / proposalCount,
          ),
        ),
      ),
    };
    if (
      remainingRequests < limits.modelRequests ||
      remainingTools < limits.toolCalls ||
      remainingMs < limits.elapsedMs ||
      currentRun.budget.maxTokens - currentRun.usage.tokens < limits.tokens
    )
      throw new Error("剩余额度不足以保持单次改进的固定实验预算，实验已暂停");

    type Receipt = {
      state: "prepared" | "pending" | "responded" | "complete";
      requestHash: string;
      text?: string;
      tokens?: number;
      modelRequests: number;
    };
    const usage: EvolutionUsage = {
      modelRequests: 0,
      tokens: 0,
      toolCalls: 0,
      elapsedMs: 0,
    };
    const previousElapsed = await store.elapsed(
      input.run.ownerId,
      input.run.id,
      key,
    );
    const started = Date.now();
    const controller = new AbortController();
    const abort = () =>
      controller.abort(input.signal?.reason ?? new Error("演化实验已暂停"));
    input.signal?.addEventListener("abort", abort, { once: true });
    if (input.signal?.aborted) abort();
    let elapsedTail = Promise.resolve();
    const persistElapsed = () =>
      store.recordElapsed(
        input.run.ownerId,
        input.run.id,
        key,
        previousElapsed + Date.now() - started,
      );
    const heartbeat = setInterval(() => {
      elapsedTail = elapsedTail
        .then(async () => {
          await persistElapsed();
          const run = await store.getRun(input.run.ownerId, input.run.id);
          if (!run || !["running", "queued"].includes(run.status))
            controller.abort(new Error("演化实验已暂停或达到资源上限"));
        })
        .catch((error: unknown) => controller.abort(error));
    }, 2000);
    heartbeat.unref();
    let activeRequest: { key: string; receipt: Receipt } | undefined;
    try {
      const model = createModel(connection, {
        beforeRequest: async () => {
          controller.signal.throwIfAborted();
          if (!activeRequest) throw new Error("模型请求没有持久执行记录");
          await store.consumeUsage(
            input.run.ownerId,
            input.run.id,
            key + ":request:" + randomUUID(),
            { modelRequests: 1 },
          );
          await connection.beforeRequest?.();
          activeRequest.receipt.state = "pending";
          activeRequest.receipt.modelRequests++;
          await store.repo.setSetting(activeRequest.key, activeRequest.receipt);
          usage.modelRequests++;
        },
      });
      const artifacts = input.parent.artifacts.filter(
        (item) => item.path !== "meta_agent.py",
      );
      artifacts.push(
        ...input.meta.artifacts.filter((item) => item.path === "meta_agent.py"),
      );

      const result = await this.container(
        {
          mode: "meta",
          model: connection.model,
          artifacts,
          iterationsLeft:
            input.run.budget.maxGenerations - input.run.generation,
          limits: {
            modelRequests: limits.modelRequests,
            toolCalls: limits.toolCalls,
          },
          context: {
            objective: input.run.objective,
            mode: input.run.mode,
            resourceLimits: limits,
            experiences: input.experiences,
            developmentFeedback: input.developmentFeedback,
            editable:
              input.run.mode === "recursive"
                ? [
                    "task_agent.py",
                    "meta_agent.py",
                    "skills",
                    "tools",
                    "policies",
                  ]
                : ["task_agent.py", "skills", "tools", "policies"],
          },
        },
        async (method, params, id, signal) => {
          if (method === "tool.admit") {
            toolRequest.parse(params);
            await persistElapsed();
            await store.consumeUsage(
              input.run.ownerId,
              input.run.id,
              key + ":tool:" + randomUUID(),
              { toolCalls: 1 },
            );
            usage.toolCalls++;
            return { allowed: true };
          }
          if (method !== "model.complete")
            throw new Error("改进 Agent 无权调用生产研究工具");
          const request = modelRequest.parse(params);
          const requestHash = createHash("sha256")
            .update(JSON.stringify(request))
            .digest("hex");
          // The ordinal distinguishes intentional repeated requests; the hash detects changed replay inputs.
          const receiptKey = key + ":model:" + id;
          let receipt = await store.repo.getSetting<Receipt>(receiptKey);
          if (receipt && receipt.requestHash !== requestHash)
            throw new Error("恢复时模型请求与保存的请求不一致，已停止自动重放");
          if (receipt?.state === "pending")
            throw new Error(
              "此前模型请求结果不确定，已暂停自动重试；请检查实验调用记录",
            );
          if (receipt?.state === "responded" || receipt?.state === "complete") {
            if (
              typeof receipt.tokens !== "number" ||
              !Number.isSafeInteger(receipt.tokens) ||
              receipt.tokens < 0
            )
              throw new Error(
                "此前模型结果缺少可核验的 token 用量，已暂停自动重试",
              );
            if (receipt.state === "responded") {
              await store.recordUsage(
                input.run.ownerId,
                input.run.id,
                receiptKey + ":settled",
                { tokens: receipt.tokens },
              );
              receipt.state = "complete";
              await store.repo.setSetting(receiptKey, receipt);
            }
            usage.tokens += receipt.tokens;
            usage.modelRequests += receipt.modelRequests;
            return {
              text: receipt.text,
              usage: { totalTokens: receipt.tokens },
            };
          }
          receipt ??= { state: "prepared", requestHash, modelRequests: 0 };
          await store.repo.setSetting(receiptKey, receipt);
          activeRequest = { key: receiptKey, receipt };
          await persistElapsed();
          const latest = await store.getRun(input.run.ownerId, input.run.id);
          if (!latest) throw new Error("演化实验不存在");
          const remainingTokens = Math.min(
            latest.budget.maxTokens - latest.usage.tokens,
            limits.tokens - usage.tokens,
          );
          if (remainingTokens <= 0)
            throw new Error("演化实验已达到 token 上限");
          const response = await generateText({
            model,
            messages: request.messages,
            maxRetries: 0,
            abortSignal: signal,
            maxOutputTokens: effectiveOutputTokens(
              connection,
              Math.min(request.maxTokens ?? 8192, 16384, remainingTokens),
            ),
          });
          const tokens = response.totalUsage.totalTokens;
          // Save the response before settlement. A crash during settlement can replay the receipt without another model call.
          receipt = {
            ...activeRequest.receipt,
            state: "responded",
            text: response.text,
            tokens,
          };
          await store.repo.setSetting(receiptKey, receipt);
          if (
            tokens === undefined ||
            !Number.isSafeInteger(tokens) ||
            tokens < 0
          )
            throw new Error("模型未提供可核验的 token 用量，实验已暂停");
          await store.recordUsage(
            input.run.ownerId,
            input.run.id,
            receiptKey + ":settled",
            { tokens },
          );
          receipt.state = "complete";
          await store.repo.setSetting(receiptKey, receipt);
          usage.tokens += tokens;
          await store.repo.setSetting(key + ":trace:" + id, {
            messages: request.messages,
            response: response.text,
            reportedModel: response.response.modelId,
            usage: response.totalUsage,
          });
          activeRequest = undefined;
          return { text: response.text, usage: { totalTokens: tokens } };
        },
        controller.signal,
        limits.elapsedMs,
      );
      if (usage.tokens > limits.tokens)
        throw new Error("本次改进的实际 token 用量超过固定实验预算");
      if (result.upstreamCommit !== input.parent.upstreamCommit)
        throw new Error("官方基座版本不一致");
      if (!result.artifacts) throw new Error("改进器没有返回候选代码");
      if (input.run.mode !== "recursive") {
        const initial = input.meta.artifacts.find(
          (item) => item.path === "meta_agent.py",
        )?.content;
        if (
          result.artifacts.find((item) => item.path === "meta_agent.py")
            ?.content !== initial
        )
          throw new Error("固定改进器对照不允许修改改进器");
      }
      usage.elapsedMs = previousElapsed + Date.now() - started;
      const proposal: ProposalResult = {
        name: "演化候选 " + (input.run.generation + 1),
        rationale:
          result.rationale ||
          "官方改进 Agent 提交的候选修改，效果以独立实验为准。",
        instructions: input.parent.instructions,
        artifacts: result.artifacts,
        usage,
      };
      await store.repo.setSetting(key, proposal);
      return proposal;
    } finally {
      clearInterval(heartbeat);
      input.signal?.removeEventListener("abort", abort);
      await elapsedTail;
      await persistElapsed();
    }
  }

  researchLoop(revision: AgentRevision): ResearchLoop {
    return async (context) => this.research(revision, context);
  }
  private async research(
    revision: AgentRevision,
    context: ResearchLoopContext,
  ): Promise<ResearchLoopResult> {
    const stream = new TransformStream<unknown, unknown>();
    const writer = stream.writable.getWriter();
    const responseMessages: ModelMessage[] = [];
    const done = (async () => {
      const started = Date.now();
      try {
        const researchTools = await Promise.all(
          Object.entries(context.tools).map(async ([name, definition]) => ({
            name,
            description: definition.description ?? "",
            input_schema: await asSchema(definition.inputSchema).jsonSchema,
          })),
        );
        const result = await this.container(
          {
            mode: "task",
            model: "host-selected",
            artifacts: revision.artifacts,
            inputs: {
              domain: "industry_research",
              instructions: context.system,
              messages: context.messages,
            },
            researchTools,
            limits: {
              modelRequests: context.maxSteps,
              toolCalls: context.maxSteps * 4,
            },
          },
          async (method, params, id, signal) => {
            if (method === "model.complete") {
              const request = modelRequest.parse(params);
              const response = await generateText({
                model: context.model,
                messages: request.messages,
                abortSignal: signal,
                maxRetries: 0,
                maxOutputTokens: Math.min(
                  context.maxOutputTokens,
                  request.maxTokens ?? context.maxOutputTokens,
                ),
              });
              responseMessages.push(...response.response.messages);
              await writer.write({
                type: "finish-step",
                usage: response.totalUsage,
              });
              if (response.totalUsage.totalTokens === undefined)
                throw new Error("模型未提供可核验的 token 用量，研究已暂停");
              await context.checkpoint([
                ...context.messages,
                ...responseMessages,
              ]);
              return {
                text: response.text,
                usage: { totalTokens: response.totalUsage.totalTokens },
              };
            }
            const request = toolRequest.parse(params),
              definition = context.tools[request.name];
            if (!definition?.execute)
              throw new Error("研究工具未授权：" + request.name);
            const validated = await asSchema(definition.inputSchema).validate?.(
              request.arguments,
            );
            if (validated && !validated.success)
              throw new Error("研究工具参数不符合定义");
            const toolCallId = "hyper-" + randomUUID();
            await writer.write({
              type: "tool-call",
              toolName: request.name,
              toolCallId,
              input: request.arguments,
            });
            const output = await definition.execute(request.arguments, {
              toolCallId,
              messages: context.messages,
              abortSignal: signal,
              context: undefined,
            });
            if (
              output &&
              typeof output === "object" &&
              Symbol.asyncIterator in output
            )
              throw new Error("研究工具返回了不支持的异步结果");
            responseMessages.push({
              role: "user",
              content:
                "Tool result " + request.name + ": " + JSON.stringify(output),
            });
            await writer.write({
              type: "tool-result",
              toolName: request.name,
              toolCallId,
              output,
            });
            return output;
          },
          context.signal,
        );
        if (result.upstreamCommit !== revision.upstreamCommit)
          throw new Error("研究代码基座版本不一致");
        const text =
          typeof result.prediction === "string"
            ? result.prediction
            : JSON.stringify(result.prediction ?? "");
        if (!text.trim() || text === "None")
          throw new Error("研究 Agent 没有交付有效结果");
        responseMessages.push({ role: "assistant", content: text });
        await writer.write({ type: "text-delta", text });
        await writer.close();
        return text;
      } catch (error) {
        await writer.abort(error);
        throw error;
      }
    })();
    void done.catch(() => undefined);
    const finishReason = done.then(() => "stop");
    const messages = done.then(() => responseMessages);
    void finishReason.catch(() => undefined);
    void messages.catch(() => undefined);
    return {
      fullStream: stream.readable,
      text: done,
      finishReason,
      responseMessages: messages,
    };
  }
}
