import { randomUUID } from "node:crypto";
import type { RuntimeStatus } from "@consensus/contracts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  isStepCount,
  type JSONSchema7,
  jsonSchema,
  type ModelMessage,
  streamText,
  tool,
} from "ai";
import {
  createModel,
  effectiveOutputTokens,
  type ModelConnection,
} from "./model-factory.js";
import type { BeforeModelRequest } from "./model-network.js";

type JsonObject = Record<string, unknown>;

/** Events consumed by the existing research engine and web client. */
export interface RuntimeEvent {
  method: string;
  params: JsonObject;
  threadId?: string;
  turnId?: string;
}

export interface RuntimeThread {
  threadId: string;
  model: string | null;
  modelProvider?: string | null;
}

export interface ThreadOptions {
  cwd?: string;
  instructions?: string;
  review?: boolean;
  planning?: boolean;
  metadata?: boolean;
}

export interface TurnOptions {
  threadId: string;
  prompt: string;
  outputSchema?: Record<string, unknown>;
  signal?: AbortSignal;
  onEvent?: (event: RuntimeEvent) => void | Promise<void>;
}

export interface TurnResult {
  threadId: string;
  turnId: string;
  status: "completed" | "interrupted";
  text: string;
  output?: unknown;
}

export interface ProviderRuntimeOptions extends ModelConnection {
  providerId: string;
  mcp?: { url: string; bearerToken: string; toolNames?: string[] };
  onEvent?: (event: RuntimeEvent) => void | Promise<void>;
  requestTimeoutMs?: number;
  /** Maximum model/tool steps for a single turn. */
  maxSteps?: number;
  maxOutputTokens?: number;
  maxRetries?: number;
  /** Runs for each HTTP inference request, including SDK retries. */
  beforeRequest?: BeforeModelRequest;
}

export type AiSdkRuntimeOptions = ProviderRuntimeOptions;

interface ThreadState {
  options: ThreadOptions;
  messages: ModelMessage[];
}

const RESEARCH_TOOLS = new Set([
  "source_fetch",
  "source_date",
  "evidence_list",
  "claim_add",
  "criteria_freeze",
  "consensus_freeze",
  "hypothesis_add",
  "hypothesis_resolve",
  "report_save",
  "research_assess",
  "research_state",
  "calculate",
  "ask_user",
  "present_plan",
  "progress",
  "deliver",
]);
const PLANNING_TOOLS = new Set([
  "research_state",
  "ask_user",
  "present_plan",
  "progress",
]);
const REVIEW_TOOLS = new Set(["evidence_list"]);
const SAFETY_INSTRUCTIONS =
  "Use public sources and the configured research tools. Preserve evidence identifiers, distinguish observed facts from hypotheses and predictions, and never invent citations or access paths outside the assigned research task.";

function record(value: unknown): JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : {};
}

function event(method: string, params: JsonObject): RuntimeEvent {
  return { method, params };
}

function textContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(textContent).join("");
  const objectValue = record(value);
  if (typeof objectValue.text === "string") return objectValue.text;
  if (Array.isArray(objectValue.content))
    return textContent(objectValue.content);
  return JSON.stringify(value ?? "");
}

function parseOutput(text: string): unknown {
  const candidate = text
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "");
  try {
    return JSON.parse(candidate) as unknown;
  } catch {
    return { text };
  }
}

function totalTokenCount(value: unknown): number | undefined {
  const usage = record(value);
  const direct = [usage.totalTokens, usage.totalTokenCount].find(
    (item): item is number => typeof item === "number" && Number.isFinite(item),
  );
  if (direct !== undefined) return direct;
  const input = usage.inputTokens ?? usage.promptTokens;
  const output = usage.outputTokens ?? usage.completionTokens;
  return typeof input === "number" && typeof output === "number"
    ? input + output
    : undefined;
}

/**
 * UTF-8 bytes are a conservative allowance, not an exact model tokenizer.
 * Remove only completed user rounds, keeping tool calls and results together.
 */
function fitConversation(
  history: ModelMessage[],
  current: ModelMessage,
  system: string,
  tools: unknown,
  contextWindow: number | null | undefined,
  outputBudget: number,
): ModelMessage[] {
  let messages = [...history, current];
  if (contextWindow == null) return messages;
  const inputAllowance = contextWindow - outputBudget - 1024;
  const exceedsAllowance = () =>
    Buffer.byteLength(JSON.stringify({ system, messages, tools }), "utf8") >
    inputAllowance;
  while (exceedsAllowance()) {
    const nextRound = messages.findIndex(
      (message, index) => index > 0 && message.role === "user",
    );
    if (nextRound < 0)
      throw Object.assign(
        new Error(
          "当前研究输入按保守估算可能超过模型上下文上限，请缩小输入范围或配置更大上下文模型",
        ),
        {
          code: "MODEL_CONTEXT_LIMIT",
        },
      );
    messages = messages.slice(nextRound);
  }
  return messages;
}

/**
 * Provider runtime built on Vercel AI SDK.
 *
 * The runtime owns protocol translation and stream/event adaptation. Research
 * state remains in MCP tools, so changing providers does not change task
 * authorization or persistence rules.
 */
export class ProviderRuntime {
  private readonly threads = new Map<string, ThreadState>();
  private started = false;

  constructor(private readonly options: ProviderRuntimeOptions) {}

  async start(): Promise<RuntimeStatus> {
    this.started = true;
    return this.status();
  }

  async status(): Promise<RuntimeStatus> {
    return {
      ready: this.started,
      authenticated: this.started && Boolean(this.options.apiKey),
      model: this.options.model,
      version: `ai-sdk:${this.options.protocol}`,
      message: this.started ? `已连接 ${this.options.providerId}` : "尚未启动",
    };
  }

  async stop(): Promise<void> {
    this.started = false;
    this.threads.clear();
  }

  async startThread(options: ThreadOptions = {}): Promise<RuntimeThread> {
    if (!this.started) await this.start();
    const threadId = randomUUID();
    this.threads.set(threadId, { options, messages: [] });
    return {
      threadId,
      model: this.options.model,
      modelProvider: this.options.providerId,
    };
  }

  async resumeThread(
    threadId: string,
    options: ThreadOptions = {},
  ): Promise<RuntimeThread> {
    const previous = this.threads.get(threadId);
    this.threads.set(threadId, {
      options,
      messages: previous?.messages ?? [],
    });
    return {
      threadId,
      model: this.options.model,
      modelProvider: this.options.providerId,
    };
  }

  async runTurn(options: TurnOptions): Promise<TurnResult> {
    if (options.signal?.aborted) {
      throw Object.assign(new Error("研究已取消"), { code: "ABORTED" });
    }
    const thread = this.threads.get(options.threadId);
    if (!thread) throw new Error("AI 对话线程不存在");
    if (!this.started) await this.start();

    const turnId = randomUUID();
    let finalText = "";
    await this.emit(
      options,
      event("turn/started", {
        threadId: options.threadId,
        turn: { id: turnId, status: "inProgress" },
      }),
    );

    const timeout = new AbortController();
    const timer = setTimeout(
      () => timeout.abort(new Error("模型请求超时")),
      this.options.requestTimeoutMs ?? 120_000,
    );
    const abort = () => timeout.abort(options.signal?.reason);
    options.signal?.addEventListener("abort", abort, { once: true });
    try {
      const tools = await this.tools(thread.options, timeout.signal);
      const model = createModel(this.options, {
        beforeRequest: this.options.beforeRequest,
      });
      const system = [
        SAFETY_INSTRUCTIONS,
        thread.options.instructions,
        options.outputSchema
          ? `Return a single JSON object matching this schema: ${JSON.stringify(options.outputSchema)}`
          : undefined,
      ]
        .filter(Boolean)
        .join("\n\n");
      const reasoning =
        this.options.profile?.features?.reasoning === "supported" ||
        this.options.profile?.thinking === "enabled";
      const outputBudget = effectiveOutputTokens(
        this.options,
        this.options.maxOutputTokens ??
          (thread.options.metadata ? 4096 : reasoning ? 16_384 : 8192),
      );
      const messages = fitConversation(
        thread.messages,
        { role: "user", content: options.prompt },
        system,
        tools,
        this.options.profile?.contextWindow,
        outputBudget,
      );
      const result = streamText({
        model,
        system,
        messages,
        tools,
        stopWhen: isStepCount(this.options.maxSteps ?? 12),
        // MCP writes are task-scoped; serial execution prevents concurrent
        // claim/consensus updates from observing an inconsistent state.
        toolCallConcurrency: 1,
        maxOutputTokens: outputBudget,
        maxRetries: this.options.maxRetries ?? 1,
        abortSignal: timeout.signal,
        // The fullStream handler persists sanitized failures; avoid duplicate SDK stderr dumps.
        onError: () => undefined,
      });

      for await (const part of result.fullStream) {
        const chunk = record(part);
        switch (chunk.type) {
          case "text-delta": {
            const delta =
              typeof chunk.text === "string"
                ? chunk.text
                : String(chunk.delta ?? "");
            if (!delta) break;
            finalText += delta;
            const itemId = `${turnId}:message`;
            await this.emit(
              options,
              event("item/agentMessage/delta", {
                threadId: options.threadId,
                turnId,
                itemId,
                delta,
              }),
            );
            break;
          }
          case "tool-call": {
            const toolName = String(chunk.toolName ?? chunk.name ?? "unknown");
            const itemId = `${turnId}:${String(chunk.toolCallId ?? randomUUID())}`;
            await this.emit(
              options,
              event("item/started", {
                threadId: options.threadId,
                turnId,
                item: {
                  id: itemId,
                  type: "mcpToolCall",
                  tool: toolName,
                  status: "inProgress",
                  input: chunk.input,
                },
              }),
            );
            break;
          }
          case "tool-result":
          case "tool-error": {
            const toolName = String(chunk.toolName ?? chunk.name ?? "unknown");
            const itemId = `${turnId}:${String(chunk.toolCallId ?? "tool")}`;
            await this.emit(
              options,
              event("item/completed", {
                threadId: options.threadId,
                turnId,
                item: {
                  id: itemId,
                  type: "mcpToolCall",
                  tool: toolName,
                  status: chunk.type === "tool-error" ? "failed" : "completed",
                  ...(chunk.type === "tool-error"
                    ? { error: chunk.error }
                    : { output: chunk.output }),
                },
              }),
            );
            break;
          }
          case "finish-step":
          case "finish": {
            const totalTokens = totalTokenCount(
              chunk.totalUsage ?? chunk.usage,
            );
            if (totalTokens !== undefined) {
              await this.emit(
                options,
                event("thread/tokenUsage/updated", {
                  threadId: options.threadId,
                  tokenUsage: { total: { totalTokens } },
                }),
              );
            }
            break;
          }
          case "error":
            throw chunk.error instanceof Error
              ? chunk.error
              : Object.assign(
                  new Error(textContent(chunk.error), { cause: chunk.error }),
                  record(chunk.error),
                );
        }
      }

      const finishReason = await result.finishReason;
      if (finishReason === "length")
        throw Object.assign(
          new Error("模型输出达到 token 上限，请提高输出预算后继续"),
          {
            code: "MODEL_OUTPUT_TRUNCATED",
          },
        );
      if (finishReason === "content-filter")
        throw Object.assign(
          new Error("模型服务未返回本轮内容，请调整研究问题后重试"),
          {
            code: "MODEL_CONTENT_FILTERED",
          },
        );
      if (
        finishReason === "error" ||
        finishReason === "other" ||
        finishReason === "interrupted"
      )
        throw Object.assign(
          new Error("模型响应未正常结束，请检查服务状态后重试"),
          {
            code: "MODEL_INCOMPLETE_RESPONSE",
          },
        );
      const responseMessages = await result.responseMessages;
      if (!responseMessages.length)
        throw Object.assign(new Error("模型服务没有返回可用内容"), {
          code: "MODEL_EMPTY_RESPONSE",
        });

      const messageItemId = `${turnId}:message`;
      await this.emit(
        options,
        event("item/completed", {
          threadId: options.threadId,
          turnId,
          item: {
            id: messageItemId,
            type: "agentMessage",
            text: finalText,
            phase: "final_answer",
          },
        }),
      );
      await this.emit(
        options,
        event("turn/completed", {
          threadId: options.threadId,
          turn: { id: turnId, status: "completed" },
        }),
      );
      thread.messages = [...messages, ...responseMessages];
      return {
        threadId: options.threadId,
        turnId,
        status: "completed",
        text: finalText,
        output: options.outputSchema ? parseOutput(finalText) : undefined,
      };
    } catch (error) {
      if (options.signal?.aborted) {
        await this.emit(
          options,
          event("turn/completed", {
            threadId: options.threadId,
            turn: { id: turnId, status: "interrupted" },
          }),
        );
        return {
          threadId: options.threadId,
          turnId,
          status: "interrupted",
          text: finalText,
        };
      }
      if (timeout.signal.aborted) {
        throw Object.assign(new Error("模型请求超时"), { code: "TIMEOUT" });
      }
      throw error;
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
    }
  }

  async review(options: {
    prompt: string;
    outputSchema?: Record<string, unknown>;
    signal?: AbortSignal;
    onEvent?: (event: RuntimeEvent) => void | Promise<void>;
  }): Promise<TurnResult & { model: string | null }> {
    const thread = await this.startThread({ review: true });
    const turn = await this.runTurn({ ...options, threadId: thread.threadId });
    return { ...turn, model: this.options.model };
  }

  private async tools(options: ThreadOptions, signal: AbortSignal) {
    if (!this.options.mcp || options.metadata) return {};
    const allowed = options.review
      ? REVIEW_TOOLS
      : options.planning
        ? PLANNING_TOOLS
        : RESEARCH_TOOLS;
    const listed = await this.listMcpTools(signal);
    const entries = listed
      .filter(
        (item) =>
          allowed.has(item.name) &&
          (!this.options.mcp?.toolNames ||
            this.options.mcp.toolNames.includes(item.name)),
      )
      .map(
        (item) =>
          [
            item.name,
            tool({
              description: item.description,
              inputSchema: jsonSchema((item.inputSchema ?? {}) as JSONSchema7),
              execute: async (input: unknown) =>
                this.callTool(item.name, record(input), signal),
            }),
          ] as const,
      );
    return Object.fromEntries(entries);
  }

  private async listMcpTools(signal: AbortSignal): Promise<
    Array<{
      name: string;
      description?: string;
      inputSchema?: Record<string, unknown>;
    }>
  > {
    if (!this.options.mcp) return [];
    const client = await this.mcpClient(signal);
    try {
      const listed = await client.listTools();
      return listed.tools as Array<{
        name: string;
        description?: string;
        inputSchema?: Record<string, unknown>;
      }>;
    } finally {
      await client.close().catch(() => undefined);
    }
  }

  private async callTool(
    name: string,
    args: JsonObject,
    signal: AbortSignal,
  ): Promise<unknown> {
    const client = await this.mcpClient(signal);
    try {
      signal.throwIfAborted();
      return await client.callTool({ name, arguments: args });
    } finally {
      await client.close().catch(() => undefined);
    }
  }

  private async mcpClient(signal: AbortSignal) {
    if (!this.options.mcp) throw new Error("未配置研究 MCP 工具");
    signal.throwIfAborted();
    const transport = new StreamableHTTPClientTransport(
      new URL(this.options.mcp.url),
      {
        requestInit: {
          headers: { Authorization: `Bearer ${this.options.mcp.bearerToken}` },
          signal,
        },
      },
    );
    const client = new Client({
      name: "consensus-agent-ai-sdk",
      version: "0.1.0",
    });
    await client.connect(transport);
    return client;
  }

  private async emit(options: TurnOptions, value: RuntimeEvent) {
    await this.options.onEvent?.(value);
    await options.onEvent?.(value);
  }
}

export { ProviderRuntime as AiSdkRuntime };
