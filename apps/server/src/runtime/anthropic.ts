import { randomUUID } from "node:crypto";
import type { RuntimeStatus } from "@consensus/contracts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {
  RuntimeEvent,
  RuntimeThread,
  ThreadOptions,
  TurnOptions,
  TurnResult,
} from "./codex.js";

type JsonObject = Record<string, unknown>;
type Message = {
  role: "user" | "assistant";
  content: string | Array<JsonObject>;
};
type Tool = {
  name: string;
  description?: string;
  input_schema: Record<string, unknown>;
};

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

function object(value: unknown): JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : {};
}

function textContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const content = (value as JsonObject).content;
    if (Array.isArray(content)) return textContent(content);
  }
  if (Array.isArray(value))
    return value
      .map((item) => {
        const entry = object(item);
        if (typeof entry.text === "string") return entry.text;
        return textContent(entry.content);
      })
      .join("");
  return "";
}

function endpoint(baseUrl: string, fullUrl = false): string {
  if (fullUrl) return baseUrl;
  const value = baseUrl.replace(/\/+$/, "");
  return value.endsWith("/messages") ? value : `${value}/messages`;
}

async function* events(response: Response, signal?: AbortSignal) {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let eventName = "";
  for (;;) {
    signal?.throwIfAborted();
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        const raw = line.slice(5).trim();
        if (!raw || raw === "[DONE]") continue;
        try {
          yield { name: eventName, value: JSON.parse(raw) as JsonObject };
        } catch {
          // Providers sometimes send keep-alive comments or incomplete frames.
        }
      }
    }
  }
}

function event(method: string, params: JsonObject): RuntimeEvent {
  return { method, params } as unknown as RuntimeEvent;
}

export interface AnthropicRuntimeOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  providerId: string;
  fullUrl?: boolean;
  mcp?: { url: string; bearerToken: string; toolNames?: string[] };
  onEvent?: (event: RuntimeEvent) => void | Promise<void>;
  requestTimeoutMs?: number;
}

interface ThreadState {
  options: ThreadOptions;
  messages: Message[];
}

interface ParsedResponse {
  text: string;
  blocks: JsonObject[];
  stopReason: string | null;
}

/**
 * Anthropic Messages adapter for the existing research runtime contract.
 * It owns only protocol translation; research state and tools remain in the
 * existing MCP server, so provider changes cannot bypass task guards.
 */
export class AnthropicRuntime {
  private readonly threads = new Map<string, ThreadState>();
  private started = false;
  private readonly turnIds = new Map<string, string>();

  constructor(private readonly options: AnthropicRuntimeOptions) {}

  async start(): Promise<RuntimeStatus> {
    this.started = true;
    return {
      ready: true,
      authenticated: true,
      model: this.options.model,
      version: "anthropic-messages",
      message: `已连接 ${this.options.providerId}`,
    };
  }

  async status(): Promise<RuntimeStatus> {
    return {
      ready: this.started,
      authenticated: this.started,
      model: this.options.model,
      version: "anthropic-messages",
      message: this.started ? `已连接 ${this.options.providerId}` : "尚未启动",
    };
  }

  async stop(): Promise<void> {
    this.started = false;
    this.threads.clear();
    this.turnIds.clear();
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
    const existing = this.threads.get(threadId);
    if (existing) existing.options = options;
    else this.threads.set(threadId, { options, messages: [] });
    return {
      threadId,
      model: this.options.model,
      modelProvider: this.options.providerId,
    };
  }

  async runTurn(options: TurnOptions): Promise<TurnResult> {
    if (options.signal?.aborted)
      throw Object.assign(new Error("研究已取消"), { code: "ABORTED" });
    const thread = this.threads.get(options.threadId);
    if (!thread) throw new Error("Anthropic 对话线程不存在");
    const turnId = randomUUID();
    this.turnIds.set(options.threadId, turnId);
    await this.emit(
      options,
      event("turn/started", {
        threadId: options.threadId,
        turn: { id: turnId, status: "inProgress" },
      }),
    );
    thread.messages.push({ role: "user", content: options.prompt });
    let finalText = "";
    try {
      for (let round = 0; round < 12; round += 1) {
        options.signal?.throwIfAborted();
        const tools = await this.tools(thread.options);
        const parsed = await this.request(thread.messages, tools, options);
        finalText += parsed.text;
        if (parsed.text) {
          const itemId = `${turnId}:message`;
          await this.emit(
            options,
            event("item/agentMessage/delta", {
              threadId: options.threadId,
              turnId,
              itemId,
              delta: parsed.text,
            }),
          );
        }
        thread.messages.push({ role: "assistant", content: parsed.blocks });
        const uses = parsed.blocks.filter(
          (block): block is JsonObject & { type: "tool_use" } =>
            block.type === "tool_use" &&
            typeof block.id === "string" &&
            typeof block.name === "string",
        );
        if (!uses.length || parsed.stopReason !== "tool_use") break;
        const results: JsonObject[] = [];
        for (const use of uses) {
          options.signal?.throwIfAborted();
          const itemId = `${turnId}:${use.id}`;
          await this.emit(
            options,
            event("item/started", {
              threadId: options.threadId,
              turnId,
              item: {
                id: itemId,
                type: "mcpToolCall",
                tool: use.name,
                status: "inProgress",
              },
            }),
          );
          const result = await this.callTool(
            String(use.name),
            object(use.input),
            options.signal,
          );
          const resultText = textContent(result);
          results.push({
            type: "tool_result",
            tool_use_id: use.id,
            content: resultText,
          });
          await this.emit(
            options,
            event("item/completed", {
              threadId: options.threadId,
              turnId,
              item: {
                id: itemId,
                type: "mcpToolCall",
                tool: use.name,
                status: "completed",
              },
            }),
          );
        }
        thread.messages.push({ role: "user", content: results });
      }
      const itemId = `${turnId}:message`;
      await this.emit(
        options,
        event("item/completed", {
          threadId: options.threadId,
          turnId,
          item: {
            id: itemId,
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
      const output = options.outputSchema
        ? this.parseOutput(finalText)
        : undefined;
      return {
        threadId: options.threadId,
        turnId,
        status: "completed",
        text: finalText,
        output,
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
      throw error;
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

  private parseOutput(text: string): unknown {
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

  private async request(
    messages: Message[],
    tools: Tool[],
    options: TurnOptions,
  ): Promise<ParsedResponse> {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      this.options.requestTimeoutMs ?? 120_000,
    );
    const abort = () => controller.abort(options.signal?.reason);
    options.signal?.addEventListener("abort", abort, { once: true });
    try {
      const body: JsonObject = {
        model: this.options.model,
        max_tokens: 12_000,
        stream: true,
        messages,
        system:
          "Use public sources and the configured research tools. Preserve evidence identifiers, distinguish facts from inferences and predictions, and never invent citations or access paths outside the assigned research task.",
        ...(tools.length ? { tools } : {}),
      };
      if (options.outputSchema)
        body.system = `${body.system}\nReturn a single JSON object matching this schema: ${JSON.stringify(options.outputSchema)}`;
      const response = await fetch(
        endpoint(this.options.baseUrl, this.options.fullUrl),
        {
          method: "POST",
          headers: {
            "x-api-key": this.options.apiKey,
            "anthropic-version": "2023-06-01",
            accept: "text/event-stream",
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        },
      );
      if (!response.ok)
        throw new Error(
          `Anthropic 接口返回 HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`,
        );
      let text = "";
      let stopReason: string | null = null;
      const blocks: JsonObject[] = [];
      let current: JsonObject | undefined;
      for await (const item of events(response, controller.signal)) {
        const value = item.value;
        switch (item.name) {
          case "content_block_start":
            current = { ...object(value.content_block) };
            blocks.push(current);
            break;
          case "content_block_delta": {
            const delta = object(value.delta);
            if (delta.type === "text_delta" && typeof delta.text === "string") {
              text += delta.text;
              if (current)
                current.text = `${String(current.text ?? "")}${delta.text}`;
            }
            if (delta.type === "input_json_delta" && current) {
              current.inputJson = `${String(current.inputJson ?? "")}${String(delta.partial_json ?? "")}`;
            }
            break;
          }
          case "message_delta": {
            const delta = object(value.delta);
            if (typeof delta.stop_reason === "string")
              stopReason = delta.stop_reason;
            break;
          }
          case "message_stop":
            break;
        }
      }
      for (const block of blocks) {
        if (block.type === "tool_use" && typeof block.inputJson === "string") {
          try {
            block.input = JSON.parse(block.inputJson) as Record<
              string,
              unknown
            >;
          } catch {
            block.input = {};
          }
          delete block.inputJson;
        }
      }
      return { text, blocks, stopReason };
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
    }
  }

  private async tools(options: ThreadOptions): Promise<Tool[]> {
    if (!this.options.mcp || options.metadata) return [];
    const allowed = options.review
      ? REVIEW_TOOLS
      : options.planning
        ? PLANNING_TOOLS
        : RESEARCH_TOOLS;
    const transport = new StreamableHTTPClientTransport(
      new URL(this.options.mcp.url),
      {
        requestInit: {
          headers: { Authorization: `Bearer ${this.options.mcp.bearerToken}` },
        },
      },
    );
    const client = new Client({
      name: "consensus-agent-anthropic",
      version: "0.1.0",
    });
    try {
      await client.connect(transport);
      const listed = await client.listTools();
      return listed.tools
        .filter(
          (tool) =>
            allowed.has(tool.name) &&
            (!this.options.mcp?.toolNames ||
              this.options.mcp.toolNames.includes(tool.name)),
        )
        .map((tool) => ({
          name: tool.name,
          description: tool.description,
          input_schema: (tool.inputSchema ?? {}) as Record<string, unknown>,
        }));
    } finally {
      await client.close().catch(() => undefined);
    }
  }

  private async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (!this.options.mcp) throw new Error("Anthropic provider 未配置研究工具");
    const transport = new StreamableHTTPClientTransport(
      new URL(this.options.mcp.url),
      {
        requestInit: {
          headers: { Authorization: `Bearer ${this.options.mcp.bearerToken}` },
        },
      },
    );
    const client = new Client({
      name: "consensus-agent-anthropic",
      version: "0.1.0",
    });
    try {
      signal?.throwIfAborted();
      await client.connect(transport);
      const timeout = name === "source_fetch" ? 200_000 : 120_000;
      return await client.callTool({ name, arguments: args }, undefined, {
        signal,
        timeout,
        maxTotalTimeout: timeout,
      });
    } finally {
      await client.close().catch(() => undefined);
    }
  }

  private async emit(options: TurnOptions, value: RuntimeEvent) {
    await this.options.onEvent?.(value);
    await options.onEvent?.(value);
  }
}
