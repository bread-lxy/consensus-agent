import { beforeEach, describe, expect, it, vi } from "vitest";
import { RepositoryCheckpointStore } from "../src/runtime/checkpoints.js";
import type { ModelConnection } from "../src/runtime/model-factory.js";
import type {
  BeforeModelRequest,
  ModelFetch,
} from "../src/runtime/model-network.js";

interface ModelRequest {
  messages: Record<string, unknown>[];
  tools: { function: { name: string } }[];
}

const fixture = vi.hoisted(() => ({
  requests: [] as ModelRequest[],
  transports: [] as Record<string, string>[],
  calls: [] as Record<string, unknown>[],
  callOptions: [] as Record<string, unknown>[],
  fetch: vi.fn(),
  failTools: false,
}));
vi.mock("../src/runtime/model-factory.js", async (original) => {
  const actual =
    await original<typeof import("../src/runtime/model-factory.js")>();
  return {
    ...actual,
    createModel: (
      connection: ModelConnection,
      options: { beforeRequest?: BeforeModelRequest },
    ) =>
      actual.createModel(connection, {
        ...options,
        fetch: fixture.fetch as ModelFetch,
      }),
  };
});
vi.mock("@modelcontextprotocol/sdk/client/streamableHttp.js", () => ({
  StreamableHTTPClientTransport: class {
    constructor(
      _url: URL,
      options: { requestInit: { headers: Record<string, string> } },
    ) {
      fixture.transports.push(options.requestInit.headers);
    }
  },
}));
vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
  Client: class {
    async connect() {}
    async close() {}
    async listTools() {
      return {
        tools: [
          "research_state",
          "evidence_list",
          "web_search",
          "source_fetch",
          "claim_add",
          "report_save",
          "consensus_freeze",
        ].map((name) => ({
          name,
          description: name,
          inputSchema: { type: "object", properties: {} },
        })),
      };
    }
    async callTool(
      input: Record<string, unknown>,
      _schema: unknown,
      options: Record<string, unknown>,
    ) {
      fixture.calls.push(input);
      fixture.callOptions.push(options);
      if (fixture.failTools) throw new Error("connection lost after dispatch");
      return {
        content: [
          {
            type: "text",
            text: '{"evidenceIds":["11111111-1111-4111-8111-111111111111"]}',
          },
        ],
      };
    }
  },
}));

import { ProviderRuntime } from "../src/runtime/provider.js";

function checkpointStore(taskId = "task-a", data = new Map<string, unknown>()) {
  const repository = {
    async getSetting<T>(key: string): Promise<T | null> {
      return structuredClone(data.get(key) as T) ?? null;
    },
    async setSetting(key: string, value: unknown) {
      data.set(key, structuredClone(value));
    },
  };
  return { store: new RepositoryCheckpointStore(repository, taskId), data };
}
function runtime(
  extra: Partial<ConstructorParameters<typeof ProviderRuntime>[0]> = {},
) {
  return new ProviderRuntime({
    protocol: "openai_compatible",
    baseUrl: "https://models.example.com/v1",
    apiKey: "test-key",
    model: "test-model",
    providerId: "test-provider",
    maxRetries: 0,
    mcp: {
      url: "http://127.0.0.1:4311/mcp/task-a",
      bearerToken: "author-token",
      roleTokens: {
        investigator: "investigator-token",
        writer: "writer-token",
        reviewer: "reviewer-token",
      },
    },
    ...extra,
  });
}
function response(
  text: string,
  call?: { name: string; args: unknown; id?: string },
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    cost?: number;
  },
) {
  const chunks = [
    {
      delta: {
        role: "assistant",
        reasoning_content: "opaque-provider-reasoning",
      },
      finish_reason: null,
    },
    {
      delta: call
        ? {
            tool_calls: [
              {
                index: 0,
                id: call.id ?? "call-source",
                type: "function",
                function: {
                  name: call.name,
                  arguments: JSON.stringify(call.args),
                },
              },
            ],
          }
        : { content: text },
      finish_reason: null,
    },
    { delta: {}, finish_reason: call ? "tool_calls" : "stop" },
  ];
  return new Response(
    `${chunks
      .map(
        (choice) =>
          `data: ${JSON.stringify({ id: "test", object: "chat.completion.chunk", created: 1, model: "test-model", choices: [{ index: 0, ...choice }], ...(choice === chunks.at(-1) && usage ? { usage } : {}) })}\n\n`,
      )
      .join("")}data: [DONE]\n\n`,
    {
      headers: { "content-type": "text/event-stream" },
    },
  );
}
function model(
  handler: (body: ModelRequest, index: number) => Response | Promise<Response>,
) {
  fixture.fetch.mockImplementation(async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    fixture.requests.push(body);
    return handler(body, fixture.requests.length);
  });
}
beforeEach(() => {
  fixture.requests.length = 0;
  fixture.transports.length = 0;
  fixture.calls.length = 0;
  fixture.callOptions.length = 0;
  fixture.failTools = false;
  fixture.fetch.mockReset();
});

describe("durable official Agent runtime", () => {
  it("restores exact completed SDK messages after the process is replaced", async () => {
    const { store } = checkpointStore();
    model((_body, index) =>
      index === 1
        ? response("", { name: "research_state", args: {} })
        : response("Saved answer"),
    );
    const first = runtime({ checkpoints: store });
    const thread = await first.startThread();
    await first.runTurn({
      threadId: thread.threadId,
      prompt: "Inspect the public evidence",
    });
    await first.stop();
    const second = runtime({ checkpoints: store });
    await second.resumeThread(thread.threadId);
    await second.runTurn({
      threadId: thread.threadId,
      prompt: "Continue with the existing records",
    });
    expect(fixture.requests[2]?.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: "assistant",
          reasoning_content: "opaque-provider-reasoning",
          tool_calls: expect.any(Array),
        }),
        expect.objectContaining({ role: "tool", tool_call_id: "call-source" }),
      ]),
    );
    expect(fixture.calls).toHaveLength(1);
  });

  it("retains the full audit history when older rounds no longer fit model context", async () => {
    const { store } = checkpointStore();
    model(() => response("Saved answer"));
    const first = runtime({ checkpoints: store });
    const thread = await first.startThread();
    const original = `Original evidence notes: ${"x".repeat(30000)}`;
    await first.runTurn({ threadId: thread.threadId, prompt: original });
    await first.stop();
    const second = runtime({
      checkpoints: store,
      profile: { contextWindow: 16000 },
      maxOutputTokens: 1024,
    });
    await second.resumeThread(thread.threadId);
    await second.runTurn({
      threadId: thread.threadId,
      prompt: "Continue using saved research state",
    });
    const checkpoint = await store.load(thread.threadId);
    expect(
      checkpoint?.history
        ?.filter((message) => message.role === "user")
        .map((message) => message.content),
    ).toEqual([original, "Continue using saved research state"]);
    expect(
      checkpoint?.messages.some((message) => message.content === original),
    ).toBe(false);
    expect(
      fixture.requests
        .at(-1)
        ?.messages.some(
          (message: Record<string, unknown>) => message.content === original,
        ),
    ).toBe(false);
  });

  it("keeps the last completed step when the next inference request fails", async () => {
    const { store } = checkpointStore();
    model((_body, index) => {
      if (index === 2) throw new Error("provider disconnected");
      return response("", { name: "research_state", args: {} });
    });
    const first = runtime({ checkpoints: store });
    const thread = await first.startThread();
    await expect(
      first.runTurn({ threadId: thread.threadId, prompt: "Find evidence" }),
    ).rejects.toThrow();
    await first.stop();
    model(() => response("Recovered"));
    const second = runtime({ checkpoints: store });
    await second.resumeThread(thread.threadId);
    await second.runTurn({ threadId: thread.threadId, prompt: "Resume" });
    expect(fixture.requests.at(-1)?.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: "tool", tool_call_id: "call-source" }),
      ]),
    );
    expect(fixture.calls).toHaveLength(1);
  });

  it("replays an unconfirmed operation under its original id and resumes without forged protocol parts", async () => {
    const { store } = checkpointStore();
    model(() =>
      response("", { name: "source_fetch", args: {}, id: "lost-response" }),
    );
    fixture.failTools = true;
    const first = runtime({ checkpoints: store });
    const thread = await first.startThread();
    await expect(
      first.runTurn({ threadId: thread.threadId, prompt: "Read a source" }),
    ).rejects.toThrow();
    const saved = await store.load(thread.threadId);
    expect(saved?.pending).toHaveLength(1);
    expect(saved?.pending[0]?.completed).toBe(false);
    await first.stop();
    fixture.failTools = false;
    model(() => response("Recovered from the receipt"));
    const second = runtime({ checkpoints: store });
    await second.resumeThread(thread.threadId);
    await second.runTurn({ threadId: thread.threadId, prompt: "Resume" });
    const operationIds = fixture.transports
      .map((t) => t["X-Research-Operation-Id"])
      .filter(Boolean);
    expect(new Set(operationIds)).toEqual(
      new Set([`${thread.threadId}:lost-response`]),
    );
    expect(
      fixture.requests
        .at(-1)
        ?.messages.some((m: Record<string, unknown>) =>
          String(m.content).includes("already executed tool receipts"),
        ),
    ).toBe(true);
    expect((await store.load(thread.threadId))?.pending).toEqual([]);
  });

  it("keeps an uncertain final-step tool operation pending instead of declaring completion", async () => {
    const { store } = checkpointStore();
    model(() =>
      response("", { name: "source_fetch", args: {}, id: "last-step" }),
    );
    fixture.failTools = true;
    const instance = runtime({ checkpoints: store, maxSteps: 1 });
    const thread = await instance.startThread();
    await expect(
      instance.runTurn({
        threadId: thread.threadId,
        prompt: "Read a source at the step limit",
      }),
    ).rejects.toMatchObject({ code: "TOOL_RESULT_UNCERTAIN" });
    const checkpoint = await store.load(thread.threadId);
    expect(checkpoint?.pending[0]).toMatchObject({
      completed: false,
      operationId: `${thread.threadId}:last-step`,
    });
    expect(checkpoint?.completion).toBeUndefined();
  });

  it("isolates task checkpoints and rejects resuming with a different provider identity", async () => {
    const { store, data } = checkpointStore();
    const first = runtime({ checkpoints: store });
    const thread = await first.startThread();
    const otherTask = checkpointStore("task-b", data);
    expect(await otherTask.store.load(thread.threadId)).toBeNull();
    const second = runtime({ checkpoints: store, model: "different-model" });
    await expect(second.resumeThread(thread.threadId)).rejects.toMatchObject({
      code: "CHECKPOINT_MODEL_MISMATCH",
    });
  });

  it("delegates bounded isolated investigations with restricted capabilities and scoped tokens", async () => {
    const events = vi.fn();
    let parentCalls = 0;
    model((body) => {
      const system = String(body.messages[0]?.content);
      if (system.includes("You investigate only"))
        return response(
          JSON.stringify({
            summary: "Saved public evidence",
            findings: [
              {
                statement: "A sourced finding",
                evidenceIds: ["11111111-1111-4111-8111-111111111111"],
                passage: "Original source passage",
              },
            ],
            searchIds: [],
            gaps: [],
          }),
        );
      if (parentCalls++ === 0)
        return response("", {
          name: "research_delegate",
          id: "delegate",
          args: {
            tasks: [
              {
                question: "Investigate upstream demand",
                scope: "Use public filings before the cutoff",
              },
              {
                question: "Investigate downstream supply",
                scope: "Use independent public primary sources",
              },
            ],
          },
        });
      return response("Research findings received");
    });
    const instance = runtime({
      checkpoints: checkpointStore().store,
      onEvent: events,
    });
    const thread = await instance.startThread();
    await instance.runTurn({
      threadId: thread.threadId,
      prompt: "Investigate two independent questions",
    });
    const children = fixture.requests.filter((body) =>
      String(body.messages[0]?.content).includes("You investigate only"),
    );
    expect(children).toHaveLength(2);
    for (const child of children) {
      const tools = child.tools.map((t) => t.function.name);
      expect(tools).toContain("web_search");
      expect(tools).not.toContain("research_delegate");
      expect(tools).not.toContain("report_save");
      expect(tools).not.toContain("consensus_freeze");
      expect(
        child.messages.some(
          (m: Record<string, unknown>) =>
            m.content === "Investigate two independent questions",
        ),
      ).toBe(false);
    }
    expect(fixture.transports).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          Authorization: "Bearer investigator-token",
          "X-Research-Role": "investigator",
        }),
      ]),
    );
    expect(
      events.mock.calls.filter(
        ([event]) =>
          event.method === "research/child" &&
          event.params.status === "completed",
      ),
    ).toHaveLength(2);
    for (const [event] of events.mock.calls.filter(
      ([value]) =>
        value.method === "research/child" && value.params.status === "running",
    )) {
      expect(event.params.threadId).toMatch(
        /^[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-8[a-f0-9]{3}-[a-f0-9]{12}$/,
      );
      expect(event.params.question).toMatch(/^Investigate /);
      expect(event.params.question).not.toContain("Return findings");
      expect(event.params.scope).toMatch(/^Use /);
    }
  });

  it("counts requests and steps once, accumulates native token usage and only reports documented provider cost", async () => {
    const events = vi.fn();
    model((_body, index) =>
      index === 1
        ? response(
            "",
            { name: "research_state", args: {} },
            {
              prompt_tokens: 10,
              completion_tokens: 2,
              total_tokens: 12,
              cost: 0.01,
            },
          )
        : response("Completed research", undefined, {
            prompt_tokens: 20,
            completion_tokens: 3,
            total_tokens: 23,
            cost: 0.02,
          }),
    );
    const instance = runtime({ adapter: "openrouter", onEvent: events });
    const thread = await instance.startThread();
    await instance.runTurn({
      threadId: thread.threadId,
      prompt: "Read state and answer",
      onEvent: events,
    });
    expect(
      events.mock.calls.filter(([event]) => event.method === "turn/started"),
    ).toHaveLength(1);
    const totals = events.mock.calls
      .filter(([event]) => event.method === "thread/tokenUsage/updated")
      .map(([event]) => event.params.tokenUsage.total);
    expect(totals.at(-1)).toMatchObject({
      totalTokens: 35,
      inputTokens: 30,
      outputTokens: 5,
      modelRequests: 2,
      modelSteps: 2,
      costReportedSteps: 2,
    });
    expect(totals.at(-1).costUsd).toBeCloseTo(0.03);
    expect(
      events.mock.calls.filter(([event]) => event.method === "item/started"),
    ).toHaveLength(1);
  });

  it("counts retried inference attempts while leaving unreported token and monetary costs absent", async () => {
    const events = vi.fn();
    model((_body, index) =>
      index === 1
        ? new Response('{"error":{"message":"temporary failure"}}', {
            status: 503,
            headers: { "content-type": "application/json" },
          })
        : response("Recovered provider"),
    );
    const instance = runtime({ onEvent: events, maxRetries: 1 });
    const thread = await instance.startThread();
    await instance.runTurn({
      threadId: thread.threadId,
      prompt: "Retry the model transport",
    });
    const total = events.mock.calls
      .filter(([event]) => event.method === "thread/tokenUsage/updated")
      .at(-1)?.[0].params.tokenUsage.total;
    expect(total).toMatchObject({
      totalTokens: 0,
      modelRequests: 2,
      modelSteps: 1,
      costReportedSteps: 0,
    });
    expect(total.costUsd).toBeUndefined();
    expect(total.inputTokens).toBeUndefined();
    expect(total.outputTokens).toBeUndefined();
  });

  it("saves a complete checkpoint and reports a resumable step limit without announcing completion", async () => {
    const { store } = checkpointStore(),
      events = vi.fn();
    model((_body, index) =>
      response("", { name: "research_state", args: {}, id: `loop-${index}` }),
    );
    const instance = runtime({
      checkpoints: store,
      maxSteps: 2,
      onEvent: events,
    });
    const thread = await instance.startThread();
    await expect(
      instance.runTurn({
        threadId: thread.threadId,
        prompt: "Continue research until evidence is sufficient",
      }),
    ).rejects.toMatchObject({
      code: "AGENT_STEP_LIMIT",
      stepLimit: 2,
      completedSteps: 2,
      resumable: true,
    });
    const checkpoint = await store.load(thread.threadId);
    expect(checkpoint?.completion).toBeUndefined();
    expect(checkpoint?.pending).toEqual([]);
    expect(
      checkpoint?.history?.filter((message) => message.role === "tool"),
    ).toHaveLength(2);
    expect(
      events.mock.calls.some(([event]) => event.method === "runtime/stepLimit"),
    ).toBe(true);
    expect(
      events.mock.calls.some(([event]) => event.method === "turn/completed"),
    ).toBe(false);
    model(() => response("Research resumed"));
    await expect(
      instance.runTurn({
        threadId: thread.threadId,
        prompt: "Resume saved investigation",
      }),
    ).resolves.toMatchObject({ status: "completed" });
    expect(fixture.calls).toHaveLength(2);
  });

  it("allows the main investigator to continue past twelve steps under its thirty-two-step budget", async () => {
    model((_body, index) =>
      index <= 13
        ? response("", {
            name: "research_state",
            args: {},
            id: `step-${index}`,
          })
        : response("Research complete after thirteen tool calls"),
    );
    const instance = runtime();
    const thread = await instance.startThread();
    await expect(
      instance.runTurn({
        threadId: thread.threadId,
        prompt: "Investigate a multi-part question",
      }),
    ).resolves.toMatchObject({ status: "completed" });
    expect(fixture.requests).toHaveLength(14);
  });

  it("allows bounded document parsing time and passes cancellation through MCP requests", async () => {
    model((_body, index) =>
      index <= 2
        ? response("", {
            name: index === 1 ? "source_fetch" : "research_state",
            args: {},
            id: `request-${index}`,
          })
        : response("Source read complete"),
    );
    const instance = runtime();
    const thread = await instance.startThread();
    await instance.runTurn({
      threadId: thread.threadId,
      prompt: "Read and inspect an original disclosure",
    });
    expect(fixture.callOptions[0]).toMatchObject({
      timeout: 200000,
      maxTotalTimeout: 200000,
      signal: expect.any(AbortSignal),
    });
    expect(fixture.callOptions[1]).toMatchObject({
      timeout: 120000,
      maxTotalTimeout: 120000,
      signal: expect.any(AbortSignal),
    });
  });

  it("keeps reviewers read-only without exposing author assessment state", async () => {
    model(() => response('{"checked":true}'));
    const instance = runtime();
    await instance.review({ prompt: "Check only the provided evidence" });
    expect(fixture.requests[0]?.tools.map((t) => t.function.name)).toEqual([
      "evidence_list",
    ]);
    expect(fixture.transports[0]).toMatchObject({
      Authorization: "Bearer reviewer-token",
      "X-Research-Role": "reviewer",
    });
  });
});

describe("versioned research execution", () => {
  it("executes the bound research program with durable tools while keeping review on the fixed runtime", async () => {
    const { store } = checkpointStore();
    const beforeTool = vi.fn(async () => undefined);
    const researchLoop = vi.fn(
      async (
        context: import("../src/runtime/external.js").ResearchLoopContext,
      ) => {
        const tool = context.tools.research_state!;
        const call = {
          toolCallId: "inherited-call",
          messages: context.messages,
          abortSignal: context.signal,
          context: undefined,
        };
        await tool.execute!({}, call);
        await tool.execute!({}, call);
        const messages = [
          {
            role: "assistant" as const,
            content: "Versioned research completed",
          },
        ];
        await context.checkpoint([...context.messages, ...messages]);
        return {
          fullStream: new ReadableStream({
            start(controller) {
              controller.enqueue({
                type: "text-delta",
                text: "Versioned research completed",
              });
              controller.close();
            },
          }),
          text: Promise.resolve("Versioned research completed"),
          finishReason: Promise.resolve("stop"),
          responseMessages: Promise.resolve(messages),
        };
      },
    );
    model(() => response('{"reviewed":true}'));
    const instance = runtime({ checkpoints: store, beforeTool, researchLoop });
    const thread = await instance.startThread();
    const result = await instance.runTurn({
      threadId: thread.threadId,
      prompt: "Execute the approved research version",
    });
    expect(result.text).toBe("Versioned research completed");
    expect(researchLoop).toHaveBeenCalledTimes(1);
    expect(beforeTool).toHaveBeenCalledTimes(1);
    expect(fixture.calls).toHaveLength(1);
    await instance.review({ prompt: "Independently review saved evidence" });
    expect(researchLoop).toHaveBeenCalledTimes(1);
    expect(fixture.requests).toHaveLength(1);
    expect(fixture.requests[0]?.tools.map((t) => t.function.name)).toEqual([
      "evidence_list",
    ]);
    await instance.stop();
  });
});
