import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RpcProcessOptions } from "../src/runtime/rpc.js";

const protocol = vi.hoisted(() => ({
  options: undefined as RpcProcessOptions | undefined,
  calls: [] as Array<{ method: string; params: Record<string, unknown> }>,
  nextThread: 0,
  autoComplete: true,
  nextTurn: 0,
}));
vi.mock("../src/runtime/rpc.js", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../src/runtime/rpc.js")>();
  return {
    ...original,
    StdioRpcClient: class {
      running = false;
      constructor(options: RpcProcessOptions) {
        protocol.options = options;
      }
      async start() {
        this.running = true;
      }
      notify() {}
      async stop() {
        this.running = false;
        protocol.options?.onClose?.(new original.RpcError("closed", "STOPPED"));
      }
      async request(method: string, params: Record<string, unknown> = {}) {
        protocol.calls.push({ method, params });
        if (method === "initialize") return { userAgent: "protocol-fixture/0" };
        if (method === "config/read")
          return {
            config: {
              mcp_servers: { unrelated: { command: "must-not-run" } },
              plugins: { unrelatedPlugin: {} },
            },
          };
        if (method === "account/read")
          return { account: { type: "chatgpt", planType: "pro" } };
        if (method === "model/list")
          return {
            data: [
              {
                id: "available-model",
                model: "available-model",
                isDefault: true,
              },
            ],
            nextCursor: null,
          };
        if (method === "thread/start")
          return { thread: { id: "thread-" + ++protocol.nextThread } };
        if (method === "thread/resume")
          return { thread: { id: params.threadId } };
        if (method === "turn/start") {
          const threadId = String(params.threadId);
          const turnId = "turn-" + ++protocol.nextTurn;
          protocol.options?.onNotification?.({
            method: "turn/started",
            params: { threadId, turn: { id: turnId, status: "inProgress" } },
          });
          if (protocol.autoComplete)
            queueMicrotask(() =>
              protocol.options?.onNotification?.({
                method: "turn/completed",
                params: {
                  threadId,
                  turn: { id: turnId, status: "completed", items: [] },
                },
              }),
            );
          return { turn: { id: turnId, status: "inProgress" } };
        }
        if (method === "turn/interrupt") {
          queueMicrotask(() =>
            protocol.options?.onNotification?.({
              method: "turn/completed",
              params: {
                threadId: params.threadId,
                turn: { id: params.turnId, status: "interrupted", items: [] },
              },
            }),
          );
          return {};
        }
        return {};
      }
    },
  };
});

import { CodexRuntime } from "../src/runtime/codex.js";

let runtime: CodexRuntime;
let directory: string;
const runtimeTemp =
  process.platform === "win32" ? "D:/AgentData/consensus-agent/tmp" : tmpdir();
beforeEach(async () => {
  protocol.calls.length = 0;
  protocol.nextThread = 0;
  protocol.nextTurn = 0;
  protocol.autoComplete = true;
  directory = join(runtimeTemp, "runtime-" + crypto.randomUUID());
  await mkdir(directory, { recursive: true });
  runtime = new CodexRuntime({
    executable: "protocol-fixture",
    dataDir: directory,
    cwd: join(directory, "scratch"),
    mcp: {
      url: "http://127.0.0.1:4311/mcp/test",
      bearerToken: "fixture-token",
      roleTokens: { reviewer: "fixture-review-token" },
    },
  });
  await runtime.start();
});
afterEach(async () => {
  await runtime.stop();
  const expectedRoot = resolve(runtimeTemp);
  if (dirname(resolve(directory)) !== expectedRoot)
    throw new Error("Refusing unsafe test cleanup");
  await rm(directory, { recursive: true, force: true });
});

describe("Codex lifecycle orchestration (protocol fixtures, no model calls)", () => {
  it("accounts only new turn usage across multiple turns, duplicate updates and resume snapshots", async () => {
    protocol.autoComplete = false;
    const events: Array<{ method: string; params: unknown }> = [];
    const thread = await runtime.startThread();
    const notifyUsage = (
      turnId: string,
      totalTokens: number,
      lastTokens: number,
    ) =>
      protocol.options?.onNotification?.({
        method: "thread/tokenUsage/updated",
        params: {
          threadId: thread.threadId,
          turnId,
          tokenUsage: {
            total: {
              totalTokens,
              inputTokens: totalTokens - 2,
              outputTokens: 2,
            },
            last: {
              totalTokens: lastTokens,
              inputTokens: lastTokens - 1,
              outputTokens: 1,
            },
          },
        },
      });
    const complete = (turnId: string) =>
      protocol.options?.onNotification?.({
        method: "turn/completed",
        params: {
          threadId: thread.threadId,
          turn: { id: turnId, status: "completed", items: [] },
        },
      });
    const first = runtime.runTurn({
      threadId: thread.threadId,
      prompt: "first",
      onEvent: (e) => {
        events.push(e);
      },
    });
    notifyUsage("turn-1", 20, 20);
    notifyUsage("turn-1", 20, 20);
    notifyUsage("turn-1", 30, 10);
    complete("turn-1");
    await first;
    await runtime.resumeThread(thread.threadId);
    notifyUsage("turn-1", 30, 10);
    const second = runtime.runTurn({
      threadId: thread.threadId,
      prompt: "second",
      onEvent: (e) => {
        events.push(e);
      },
    });
    notifyUsage("turn-1", 30, 10); // delayed replay from the previous turn
    notifyUsage("turn-2", 45, 15);
    notifyUsage("turn-2", 40, 10);
    notifyUsage("turn-2", 45, 15);
    complete("turn-2");
    await second;
    const totals = events
      .filter((e) => e.method === "thread/tokenUsage/updated")
      .map(
        (e) =>
          e.params as {
            turnId: string;
            tokenUsage: {
              total: { totalTokens: number };
              threadTotal: { totalTokens: number };
            };
          },
      );
    expect(
      totals
        .filter((e) => e.turnId === "turn-1")
        .map((e) => e.tokenUsage.total.totalTokens),
    ).toEqual([20, 20, 30]);
    expect(
      totals
        .filter((e) => e.turnId === "turn-2")
        .map((e) => e.tokenUsage.total.totalTokens),
    ).toEqual([15, 15, 15]);
    expect(totals.at(-1)?.tokenUsage.threadTotal.totalTokens).toBe(45);
  });
  it("does not charge historic tokens when a fresh runtime resumes an existing thread", async () => {
    protocol.autoComplete = false;
    await runtime.resumeThread("old-thread");
    const usage = (turnId: string, totalTokens: number, lastTokens: number) =>
      protocol.options?.onNotification?.({
        method: "thread/tokenUsage/updated",
        params: {
          threadId: "old-thread",
          turnId,
          tokenUsage: {
            total: { totalTokens },
            last: { totalTokens: lastTokens },
          },
        },
      });
    usage("historic-turn", 1000, 400);
    const events: Array<{ method: string; params: unknown }> = [];
    const turn = runtime.runTurn({
      threadId: "old-thread",
      prompt: "continue",
      onEvent: (e) => {
        events.push(e);
      },
    });
    usage("turn-1", 1030, 30);
    usage("turn-1", 1040, 10);
    protocol.options?.onNotification?.({
      method: "turn/completed",
      params: {
        threadId: "old-thread",
        turn: { id: "turn-1", status: "completed", items: [] },
      },
    });
    await turn;
    expect(
      events
        .filter((e) => e.method === "thread/tokenUsage/updated")
        .map(
          (e) =>
            (e.params as { tokenUsage: { total: { totalTokens: number } } })
              .tokenUsage.total.totalTokens,
        ),
    ).toEqual([30, 40]);
  });
  it("uses reported last-inference usage when a resumed server omits its initial snapshot", async () => {
    protocol.autoComplete = false;
    await runtime.resumeThread("old-thread");
    const events: Array<{ method: string; params: unknown }> = [];
    const turn = runtime.runTurn({
      threadId: "old-thread",
      prompt: "continue",
      onEvent: (e) => {
        events.push(e);
      },
    });
    protocol.options?.onNotification?.({
      method: "thread/tokenUsage/updated",
      params: {
        threadId: "old-thread",
        turnId: "turn-1",
        tokenUsage: { total: { totalTokens: 1200 }, last: { totalTokens: 20 } },
      },
    });
    protocol.options?.onNotification?.({
      method: "turn/completed",
      params: {
        threadId: "old-thread",
        turn: { id: "turn-1", status: "completed", items: [] },
      },
    });
    await turn;
    expect(
      events
        .filter((e) => e.method === "thread/tokenUsage/updated")
        .map(
          (e) =>
            (e.params as { tokenUsage: { total: { totalTokens: number } } })
              .tokenUsage.total.totalTokens,
        ),
    ).toEqual([20]);
  });
  it("uses account-accessible models and disables inherited MCP servers", async () => {
    expect(await runtime.status()).toMatchObject({
      ready: true,
      authenticated: true,
      model: "available-model",
    });
    await runtime.startThread();
    const params = protocol.calls.find(
      (call) => call.method === "thread/start",
    )!.params;
    expect(params.sandbox).toBe("workspace-write");
    expect(params.approvalPolicy).toBe("on-request");
    expect(params.config).toMatchObject({
      web_search: "live",
      mcp_servers: {
        unrelated: { command: "must-not-run", enabled: false, required: false },
        consensus_research: {
          required: true,
          bearer_token_env_var: "CONSENSUS_RESEARCH_MCP_TOKEN",
          default_tools_approval_mode: "prompt",
          tools: { research_state: { approval_mode: "approve" } },
        },
      },
      plugins: { unrelatedPlugin: { enabled: false } },
    });
    expect(protocol.options?.args.join(" ")).toContain(
      "features.shell_tool=true",
    );
    expect(protocol.options?.env?.CONSENSUS_RESEARCH_MCP_TOKEN).toBe(
      "fixture-token",
    );
    expect(protocol.options?.env?.CONSENSUS_REVIEW_MCP_TOKEN).toBe(
      "fixture-review-token",
    );
    expect(protocol.options?.env?.NO_PROXY).toContain("127.0.0.1");
    expect(
      protocol.calls.some((call) => call.method === "config/value/write"),
    ).toBe(false);
  });
  it("exposes the current complete research MCP catalog without allowing arbitrary tools", async () => {
    await runtime.startThread();
    const params = protocol.calls.at(-1)!.params;
    const server = (
      params.config as {
        mcp_servers: { consensus_research: { enabled_tools: string[] } };
      }
    ).mcp_servers.consensus_research;
    expect(server.enabled_tools).toEqual(
      expect.arrayContaining([
        "sampling_plan_save",
        "proposition_save",
        "source_link",
        "research_work_update",
        "report_outline_save",
        "research_searches",
        "chart_save",
        "web_search",
        "company_filings",
        "company_facts",
        "report_save",
        "research_assess",
        "deliver",
      ]),
    );
  });
  it("requires a separate reviewer token before creating a review thread", async () => {
    await runtime.stop();
    runtime = new CodexRuntime({
      executable: "protocol-fixture",
      dataDir: directory,
      cwd: join(directory, "scratch"),
      mcp: {
        url: "http://localhost:4311/mcp/test",
        bearerToken: "research-token",
      },
    });
    await runtime.start();
    const callsBefore = protocol.calls.length;
    await expect(
      runtime.review({ prompt: "Independent review" }),
    ).rejects.toMatchObject({ code: "MISSING_REVIEW_TOKEN" });
    expect(protocol.calls).toHaveLength(callsBefore);
  });
  it("accepts only explicitly trusted remote HTTPS origins", () => {
    const options = {
      executable: "protocol-fixture",
      dataDir: directory,
      cwd: join(directory, "scratch"),
    };
    expect(
      () =>
        new CodexRuntime({
          ...options,
          allowedMcpOrigin: "https://research.example",
          mcp: {
            url: "https://research.example/mcp/task",
            bearerToken: "task-token",
          },
        }),
    ).not.toThrow();
    for (const url of [
      "https://research.example/mcp/task",
      "http://research.example/mcp/task",
      "file:///mcp/task",
    ])
      expect(
        () =>
          new CodexRuntime({
            ...options,
            mcp: { url, bearerToken: "task-token" },
          }),
      ).toThrow();
    for (const url of [
      "https://research.example.evil.test/mcp/task",
      "https://research.example@evil.test/mcp/task",
      "https://user:password@research.example/mcp/task",
      "https://research.example:444/mcp/task",
      "https://research.example/mcp/task?token=secret",
      "https://research.example/mcp/task#fragment",
    ])
      expect(
        () =>
          new CodexRuntime({
            ...options,
            allowedMcpOrigin: "https://research.example",
            mcp: { url, bearerToken: "task-token" },
          }),
      ).toThrow();
    for (const allowedMcpOrigin of [
      "https://research.example/",
      "https://research.example/mcp/task",
      "https://research.example?url=other",
      "http://research.example",
      "https://user@research.example",
    ])
      expect(
        () => new CodexRuntime({ ...options, allowedMcpOrigin }),
      ).toThrow();
  });
  it("runs title generation in an ephemeral thread with every research tool disabled", async () => {
    await runtime.startThread({ metadata: true });
    const params = protocol.calls.find(
      (call) => call.method === "thread/start",
    )?.params;
    expect(params).toMatchObject({
      ephemeral: true,
      config: {
        web_search: "disabled",
        model_reasoning_effort: "low",
        mcp_servers: { unrelated: { enabled: false } },
        plugins: { unrelatedPlugin: { enabled: false } },
      },
    });
    if (!params) throw new Error("Missing thread parameters");
    expect(
      (params.config as { mcp_servers: Record<string, unknown> }).mcp_servers
        .consensus_research,
    ).toBeUndefined();
  });
  it("resumes the existing thread and accepts completion arriving before the start response", async () => {
    await runtime.resumeThread("existing-thread");
    expect(protocol.calls.at(-1)).toMatchObject({
      method: "thread/resume",
      params: { threadId: "existing-thread", excludeTurns: true },
    });
    await expect(
      runtime.runTurn({
        threadId: "existing-thread",
        prompt: "transport fixture",
      }),
    ).resolves.toMatchObject({
      threadId: "existing-thread",
      turnId: "turn-1",
      status: "completed",
    });
    expect(
      protocol.calls.find((call) => call.method === "turn/start")?.params,
    ).toMatchObject({ approvalPolicy: "on-request" });
  });
  it("propagates cancellation to turn/interrupt and waits for the interrupted completion", async () => {
    protocol.autoComplete = false;
    const controller = new AbortController();
    const task = runtime.runTurn({
      threadId: "cancel-thread",
      prompt: "transport fixture",
      signal: controller.signal,
    });
    controller.abort();
    await expect(task).resolves.toMatchObject({
      status: "interrupted",
      turnId: "turn-1",
    });
    expect(protocol.calls).toContainEqual({
      method: "turn/interrupt",
      params: { threadId: "cancel-thread", turnId: "turn-1" },
    });
  });
  it("creates an independent reviewer thread with only read-only research tools", async () => {
    await runtime.review({
      prompt: "Review supplied records using the fixed rubric",
    });
    const params = protocol.calls.find(
      (call) => call.method === "thread/start",
    )!.params;
    expect(
      (
        (params.config as Record<string, unknown>).mcp_servers as Record<
          string,
          unknown
        >
      ).consensus_research,
    ).toMatchObject({
      enabled_tools: ["evidence_list"],
      bearer_token_env_var: "CONSENSUS_REVIEW_MCP_TOKEN",
      http_headers: { "x-research-role": "reviewer" },
    });
    expect(params.config).toMatchObject({ web_search: "disabled" });
    const reviewerServer = (
      (params.config as Record<string, unknown>).mcp_servers as Record<
        string,
        Record<string, unknown>
      >
    ).consensus_research;
    expect(reviewerServer?.tools).toEqual({
      evidence_list: { approval_mode: "approve" },
    });

    await runtime.resumeThread("review-thread", { review: true });
    expect(protocol.calls.at(-1)).toMatchObject({
      method: "thread/resume",
      params: {
        config: {
          web_search: "disabled",
          mcp_servers: {
            consensus_research: { enabled_tools: ["evidence_list"] },
          },
        },
      },
    });
    await runtime.startThread();
    expect(protocol.calls.at(-1)).toMatchObject({
      method: "thread/start",
      params: { config: { web_search: "live" } },
    });
  });
  it("keeps clarification and planning free of web search and research writes", async () => {
    await runtime.startThread({ planning: true });
    const params = protocol.calls.find(
      (call) => call.method === "thread/start",
    )!.params;
    expect(params.config).toMatchObject({
      web_search: "disabled",
      mcp_servers: {
        consensus_research: {
          enabled_tools: [
            "research_state",
            "research_searches",
            "ask_user",
            "present_plan",
            "progress",
          ],
        },
      },
    });
    await runtime.resumeThread("thread-1", { planning: false });
    const config = protocol.calls.at(-1)!.params.config as {
      web_search: string;
      mcp_servers: { consensus_research: { enabled_tools: string[] } };
    };
    expect(config.web_search).toBe("live");
    expect(config.mcp_servers.consensus_research.enabled_tools).toContain(
      "deliver",
    );
    expect(config.mcp_servers.consensus_research.enabled_tools).toContain(
      "source_fetch",
    );
  });
  it("emits review activity without exposing any author thread to the reviewer", async () => {
    const onEvent = vi.fn();
    const review = await runtime.review({
      prompt: "Independent frozen evidence review",
      onEvent,
    });
    expect(onEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "turn/started",
        threadId: review.threadId,
      }),
    );
    const input = protocol.calls.find((call) => call.method === "turn/start")!
      .params.input;
    expect(input).toEqual([
      {
        type: "text",
        text: "Independent frozen evidence review",
        text_elements: [],
      },
    ]);
  });
  it("auto-approves low-risk commands inside the task workspace", async () => {
    await expect(
      protocol.options!.onServerRequest!({
        method: "item/commandExecution/requestApproval",
        params: {
          itemId: "safe-command",
          command: 'python -c "print(1)"',
          cwd: join(directory, "scratch"),
        },
      }),
    ).resolves.toEqual({ decision: "accept" });
  });
  it("declines sensitive or outside-workspace command requests with a diagnostic event", async () => {
    await expect(
      protocol.options!.onServerRequest!({
        method: "item/commandExecution/requestApproval",
        params: {
          itemId: "unsafe-command",
          command: "rm -rf D:/outside",
          cwd: "D:/outside",
        },
      }),
    ).resolves.toEqual({ decision: "decline" });
  });
  it("stops immediately when a required MCP tool is blocked by approval policy", async () => {
    protocol.autoComplete = false;
    const task = runtime.runTurn({
      threadId: "blocked-thread",
      prompt: "transport fixture",
    });
    const rejected = expect(task).rejects.toMatchObject({
      code: "TOOL_PERMISSION_DENIED",
    });
    protocol.options?.onNotification?.({
      method: "item/completed",
      params: {
        threadId: "blocked-thread",
        item: {
          type: "mcpToolCall",
          server: "consensus_research",
          tool: "research_state",
          status: "failed",
          error: {
            message:
              "MCP tool call requires approval, but approval policy is never",
          },
        },
      },
    });
    await rejected;
    expect(
      protocol.calls.some((call) => call.method === "turn/interrupt"),
    ).toBe(true);
  });
});
