import { beforeEach, describe, expect, it, vi } from "vitest";
import { ModelAccessError, modelAccessError } from "../src/model-errors.js";
import type { ModelConnection } from "../src/runtime/model-factory.js";
import type {
  BeforeModelRequest,
  ModelFetch,
} from "../src/runtime/model-network.js";

const fixture = vi.hoisted(() => ({
  requests: [] as Array<{
    messages: Array<Record<string, unknown>>;
    max_tokens: number;
  }>,
  tool: true,
  finishReason: "stop",
  fetch: vi.fn(),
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
vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
  Client: class {
    async connect() {}
    async close() {}
    async listTools() {
      return {
        tools: [
          {
            name: "research_state",
            description: "Read test research state",
            inputSchema: { type: "object", properties: {} },
          },
        ],
      };
    }
    async callTool() {
      return { content: [{ type: "text", text: '{"state":"fixture"}' }] };
    }
  },
}));

import { ProviderRuntime } from "../src/runtime/provider.js";

function runtime(
  extra: Partial<ConstructorParameters<typeof ProviderRuntime>[0]> = {},
) {
  return new ProviderRuntime({
    protocol: "openai_compatible",
    baseUrl: "https://models.example.com/v1",
    apiKey: "test-key",
    model: "test-model",
    providerId: "test-provider",
    mcp: { url: "http://127.0.0.1:4311/mcp/test", bearerToken: "test-token" },
    maxRetries: 0,
    ...extra,
  });
}

beforeEach(() => {
  fixture.requests.length = 0;
  fixture.tool = true;
  fixture.finishReason = "stop";
  fixture.fetch.mockReset();
  fixture.fetch.mockImplementation(async (_url: unknown, init: RequestInit) => {
    fixture.requests.push(JSON.parse(String(init.body)));
    const callTool = fixture.tool && fixture.requests.length === 1;
    const choices = [
      {
        delta: {
          role: "assistant",
          reasoning_content: callTool ? "tool-reasoning" : "answer-reasoning",
        },
        finish_reason: null,
      },
      {
        delta: callTool
          ? {
              tool_calls: [
                {
                  index: 0,
                  id: "call-state",
                  type: "function",
                  function: { name: "research_state", arguments: "{}" },
                },
              ],
            }
          : { content: "Answer" },
        finish_reason: null,
      },
      {
        delta: {},
        finish_reason: callTool ? "tool_calls" : fixture.finishReason,
      },
    ];
    const data =
      choices
        .map(
          (choice) =>
            `data: ${JSON.stringify({
              id: "fixture",
              object: "chat.completion.chunk",
              created: 1,
              model: "test-model",
              choices: [{ index: 0, ...choice }],
            })}\n\n`,
        )
        .join("") + "data: [DONE]\n\n";
    return new Response(data, {
      headers: { "content-type": "text/event-stream" },
    });
  });
});

describe("provider runtime with real SDK protocol handling", () => {
  it("retains complete reasoning and tool history across user turns", async () => {
    const instance = runtime();
    const thread = await instance.startThread();
    await instance.runTurn({
      threadId: thread.threadId,
      prompt: "Read state.",
    });
    await instance.runTurn({ threadId: thread.threadId, prompt: "Continue." });
    expect(fixture.requests[2]?.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: "assistant",
          reasoning_content: "tool-reasoning",
          tool_calls: expect.any(Array),
        }),
        expect.objectContaining({ role: "tool", tool_call_id: "call-state" }),
        expect.objectContaining({
          role: "assistant",
          reasoning_content: "answer-reasoning",
        }),
      ]),
    );
    await instance.stop();
  });

  it("reports output truncation instead of completing a partial answer", async () => {
    fixture.tool = false;
    fixture.finishReason = "length";
    const onEvent = vi.fn();
    const instance = runtime();
    const thread = await instance.startThread({ metadata: true });
    await expect(
      instance.runTurn({ threadId: thread.threadId, prompt: "Test", onEvent }),
    ).rejects.toMatchObject({ code: "MODEL_OUTPUT_TRUNCATED" });
    expect(
      onEvent.mock.calls.some(([event]) => event.method === "turn/completed"),
    ).toBe(false);
    await instance.stop();
  });

  it.each([0, 1])(
    "persists only safe HTTP failure diagnostics with %i retries",
    async (maxRetries) => {
      fixture.fetch.mockImplementation(
        async () =>
          new Response(
            JSON.stringify({
              error: {
                message:
                  "Upstream pool request could not be completed: test-key",
                code: "upstream_pool_error",
                type: "server_error",
              },
              echoedRequest: {
                prompt: "private research prompt",
                apiKey: "test-key",
              },
            }),
            {
              status: 503,
              headers: {
                "content-type": "application/json",
                "x-request-id": "request-fixture-503",
                "set-cookie": "private-session=secret",
              },
            },
          ),
      );
      const onEvent = vi.fn();
      const instance = runtime({ maxRetries });
      const thread = await instance.startThread();
      await expect(
        instance.runTurn({
          threadId: thread.threadId,
          prompt: "private research prompt",
          onEvent,
        }),
      ).rejects.toThrow("Upstream pool");
      const errors = onEvent.mock.calls
        .map(([event]) => event)
        .filter((event) => event.method === "error");
      expect(errors).toHaveLength(1);
      expect(errors[0].params).toEqual({
        agentRole: "researcher",
        threadId: thread.threadId,
        turnId: expect.any(String),
        message: "Upstream pool request could not be completed: [REDACTED]",
        statusCode: 503,
        requestId: "request-fixture-503",
        providerCode: "upstream_pool_error",
        providerType: "server_error",
        retryable: true,
      });
      expect(JSON.stringify(errors)).not.toMatch(
        /test-key|private research prompt|private-session|responseBody|responseHeaders/,
      );
      await instance.stop();
    },
  );

  it("preserves quota failure details without making an inference request", async () => {
    const quota = new ModelAccessError(
      "Trial exhausted",
      "TRIAL_QUOTA_EXHAUSTED",
      429,
      "2027-01-01T00:00:00.000Z",
    );
    const instance = runtime({
      beforeRequest: async () => {
        throw quota;
      },
    });
    const thread = await instance.startThread({ metadata: true });
    let failure: unknown;
    try {
      await instance.runTurn({ threadId: thread.threadId, prompt: "Test" });
    } catch (error) {
      failure = error;
    }
    expect(modelAccessError(failure)).toBe(quota);
    expect(fixture.fetch).not.toHaveBeenCalled();
    await instance.stop();
  });

  it("rejects an oversized current input before sending it", async () => {
    const instance = runtime({
      profile: { contextWindow: 3000, maxOutputTokens: 1024 },
    });
    const thread = await instance.startThread({ metadata: true });
    await expect(
      instance.runTurn({ threadId: thread.threadId, prompt: "x".repeat(3000) }),
    ).rejects.toMatchObject({ code: "MODEL_CONTEXT_LIMIT" });
    expect(fixture.fetch).not.toHaveBeenCalled();
    await instance.stop();
  });

  it("drops complete older rounds while keeping the current tool round intact", async () => {
    const instance = runtime({
      profile: { contextWindow: 4000, maxOutputTokens: 1024 },
    });
    const thread = await instance.startThread();
    await instance.runTurn({ threadId: thread.threadId, prompt: "old-round" });
    await instance.runTurn({
      threadId: thread.threadId,
      prompt: "new-round:" + "x".repeat(1100),
    });
    const messages = fixture.requests[2]?.messages ?? [];
    expect(messages.some((message) => message.content === "old-round")).toBe(
      false,
    );
    expect(messages.some((message) => message.role === "tool")).toBe(false);
    expect(
      messages.some((message) =>
        String(message.content).startsWith("new-round:"),
      ),
    ).toBe(true);
    await instance.stop();
  });
});
