import { generateText, isStepCount, jsonSchema, streamText, tool } from "ai";
import { describe, expect, it, vi } from "vitest";
import { modelAccessError } from "../src/model-errors.js";
import {
  createModel,
  effectiveOutputTokens,
  type ModelConnection,
  modelEndpoint,
} from "../src/runtime/model-factory.js";

const connection: ModelConnection = {
  protocol: "openai_compatible",
  baseUrl: "https://models.example.com/custom/v2",
  apiKey: "test-model-key",
  model: "test-model",
};

function completion(text = "OK") {
  return new Response(
    JSON.stringify({
      id: "chat-fixture",
      object: "chat.completion",
      created: 1,
      model: "test-model",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: text },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    }),
    { headers: { "content-type": "application/json" } },
  );
}

function streamResponse(toolCall: boolean) {
  const values = [
    {
      delta: {
        role: "assistant",
        reasoning_content: toolCall
          ? "tool-round-reasoning"
          : "answer-reasoning",
      },
      finish_reason: null,
    },
    {
      delta: toolCall
        ? {
            tool_calls: [
              {
                index: 0,
                id: "call-test",
                type: "function",
                function: { name: "probe", arguments: '{"value":"sample"}' },
              },
            ],
          }
        : { content: "OK" },
      finish_reason: null,
    },
    { delta: {}, finish_reason: toolCall ? "tool_calls" : "stop" },
  ];
  const chunks = values.map(
    (choice) =>
      `data: ${JSON.stringify({
        id: "chat-fixture",
        object: "chat.completion.chunk",
        created: 1,
        model: "test-model",
        choices: [{ index: 0, ...choice }],
      })}\n\n`,
  );
  return new Response(chunks.join("") + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  });
}

describe("shared model factory", () => {
  it("keeps custom roots and exact full URLs identical for every SDK call", async () => {
    expect(modelEndpoint(connection)).toBe(
      "https://models.example.com/custom/v2/chat/completions",
    );
    const full = "https://models.example.com/proxy/invoke?deployment=alpha";
    expect(modelEndpoint({ ...connection, baseUrl: full, fullUrl: true })).toBe(
      full,
    );
    expect(
      modelEndpoint({
        ...connection,
        baseUrl: "https://models.example.com/chat/completions",
      }),
    ).toBe("https://models.example.com/chat/completions");
    expect(
      modelEndpoint({
        ...connection,
        protocol: "anthropic_messages",
        baseUrl: "https://models.example.com/anthropic",
      }),
    ).toBe("https://models.example.com/anthropic/messages");
    expect(
      modelEndpoint({
        ...connection,
        protocol: "anthropic_messages",
        baseUrl: "https://api.anthropic.com",
      }),
    ).toBe("https://api.anthropic.com/v1/messages");
    const fetch = vi.fn(async (_url: unknown) => completion());
    await generateText({
      model: createModel(
        { ...connection, baseUrl: full, fullUrl: true },
        { fetch },
      ),
      prompt: "Test",
      maxRetries: 0,
    });
    expect(fetch.mock.calls[0]?.[0]).toBe(full);
  });

  it("uses the configured token field and clamps the budget before sending", async () => {
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(body.max_completion_tokens).toBe(1024);
      expect(body.max_tokens).toBeUndefined();
      return completion();
    });
    const configured = {
      ...connection,
      profile: {
        maxOutputTokens: 1024,
        tokenParameter: "max_completion_tokens" as const,
      },
    };
    await generateText({
      model: createModel(configured, { fetch }),
      prompt: "Test",
      maxOutputTokens: 4096,
      maxRetries: 0,
    });
    expect(effectiveOutputTokens(configured)).toBe(1024);
    expect(() => effectiveOutputTokens(connection, 8)).toThrow("至少 16");
  });

  it.each([
    ["generic", "test-model"],
    ["deepseek", "deepseek-flash"],
    ["moonshot", "kimi-k3"],
    ["alibaba", "qwen3.7-max"],
  ] as const)(
    "preserves reasoning and tool results for %s across tool and user turns",
    async (adapter, model) => {
      const bodies: Array<{ messages: Array<Record<string, unknown>> }> = [];
      const execute = vi.fn(async ({ value }: { value: string }) => ({
        echoed: value,
      }));
      const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));
        return streamResponse(bodies.length === 1);
      });
      const sdkModel = createModel(
        { ...connection, adapter, model },
        { fetch },
      );
      const first = streamText({
        model: sdkModel,
        messages: [{ role: "user", content: "Call probe with value sample." }],
        tools: {
          probe: tool({
            inputSchema: jsonSchema<{ value: string }>({
              type: "object",
              properties: { value: { type: "string" } },
              required: ["value"],
            }),
            execute,
          }),
        },
        stopWhen: isStepCount(2),
        maxRetries: 0,
      });
      await first.consumeStream({
        onError: (error) => {
          throw error;
        },
      });
      expect(execute).toHaveBeenCalledOnce();
      expect(bodies[1]?.messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            role: "assistant",
            reasoning_content: "tool-round-reasoning",
            tool_calls: expect.any(Array),
          }),
          expect.objectContaining({ role: "tool", tool_call_id: "call-test" }),
        ]),
      );
      const history = await first.responseMessages;
      const followup = streamText({
        model: sdkModel,
        messages: [
          { role: "user", content: "Call probe with value sample." },
          ...history,
          { role: "user", content: "Continue." },
        ],
        maxRetries: 0,
      });
      await followup.consumeStream({
        onError: (error) => {
          throw error;
        },
      });
      expect(bodies[2]?.messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            role: "assistant",
            reasoning_content: "tool-round-reasoning",
          }),
          expect.objectContaining({
            role: "assistant",
            reasoning_content: "answer-reasoning",
          }),
        ]),
      );
    },
  );

  it("counts every inference attempt including SDK retries", async () => {
    const beforeRequest = vi.fn(async () => undefined);
    const fetch = vi.fn(async () =>
      fetch.mock.calls.length === 1
        ? new Response(JSON.stringify({ error: { message: "Try again" } }), {
            status: 503,
            headers: { "content-type": "application/json" },
          })
        : completion(),
    );
    await generateText({
      model: createModel(connection, { beforeRequest, fetch }),
      prompt: "Test",
      maxRetries: 1,
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(beforeRequest).toHaveBeenCalledTimes(2);
  });

  it("applies zero-price constraints to free requests and rejects paid model IDs", async () => {
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(body.provider).toEqual({
        max_price: { prompt: 0, completion: 0, request: 0 },
        allow_fallbacks: false,
      });
      expect(body.plugins).toEqual([]);
      expect(body.models).toBeUndefined();
      return completion();
    });
    await generateText({
      model: createModel(
        {
          ...connection,
          adapter: "openrouter",
          model: "vendor/model:free",
          freeOnly: true,
        },
        { fetch },
      ),
      prompt: "Test",
      maxRetries: 0,
    });
    expect(() =>
      createModel({
        ...connection,
        adapter: "openrouter",
        model: "openrouter/auto",
        freeOnly: true,
      }),
    ).toThrow("免费模型");
  });

  it("does not expose a credential echoed by an upstream error", async () => {
    const fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ error: { message: connection.apiKey } }),
          { status: 401 },
        ),
    );
    await expect(
      generateText({
        model: createModel(connection, { fetch }),
        prompt: "Test",
        maxRetries: 0,
      }),
    ).rejects.not.toThrow(connection.apiKey);
  });

  it("preserves the free provider retry time without retrying paid resources", async () => {
    const fetch = vi.fn(
      async () =>
        new Response("limited", {
          status: 429,
          headers: { "retry-after": "30" },
        }),
    );
    let failure: unknown;
    const started = Date.now();
    try {
      await generateText({
        model: createModel(
          {
            ...connection,
            adapter: "openrouter",
            model: "vendor/model:free",
            freeOnly: true,
          },
          { fetch },
        ),
        prompt: "Test",
        maxRetries: 0,
      });
    } catch (error) {
      failure = error;
    }
    expect(modelAccessError(failure)?.code).toBe("TRIAL_RATE_LIMIT");
    expect(
      Date.parse(modelAccessError(failure)!.resetAt!) - started,
    ).toBeGreaterThanOrEqual(29_000);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each<{
    name: string;
    headers: Record<string, string>;
    expected: string;
  }>([
    {
      name: "daily reset without Retry-After",
      headers: { "x-ratelimit-reset": "1796083200000" },
      expected: "2026-12-01T00:00:00.000Z",
    },
    {
      name: "provider reset later than Retry-After",
      headers: { "x-ratelimit-reset": "1796083200000", "retry-after": "30" },
      expected: "2026-12-01T00:00:00.000Z",
    },
    {
      name: "Retry-After later than provider reset",
      headers: { "x-ratelimit-reset": "1796083200000", "retry-after": "86400" },
      expected: "2026-12-01T12:00:00.000Z",
    },
    {
      name: "HTTP date in Retry-After",
      headers: { "retry-after": "Mon, 30 Nov 2026 12:05:00 GMT" },
      expected: "2026-11-30T12:05:00.000Z",
    },
    {
      name: "invalid headers",
      headers: { "x-ratelimit-reset": "invalid", "retry-after": "invalid" },
      expected: "2026-11-30T12:01:00.000Z",
    },
    {
      name: "past timestamps and negative delay",
      headers: { "x-ratelimit-reset": "1", "retry-after": "-30" },
      expected: "2026-11-30T12:01:00.000Z",
    },
    {
      name: "timestamps outside the Date range",
      headers: { "x-ratelimit-reset": "1e100", "retry-after": "1e100" },
      expected: "2026-11-30T12:01:00.000Z",
    },
    {
      name: "missing headers",
      headers: {},
      expected: "2026-11-30T12:01:00.000Z",
    },
  ])(
    "honors free provider limits with $name",
    async ({ headers, expected }) => {
      const clock = vi
        .spyOn(Date, "now")
        .mockReturnValue(Date.parse("2026-11-30T12:00:00Z"));
      const cancel = vi.fn();
      const response = new Response(new ReadableStream({ cancel }), {
        status: 429,
        headers,
      });
      const fetch = vi.fn(async () => response);
      try {
        const failure = await generateText({
          model: createModel(
            {
              ...connection,
              adapter: "openrouter",
              model: "vendor/model:free",
              freeOnly: true,
            },
            { fetch },
          ),
          prompt: "Test",
          maxRetries: 0,
        }).catch((error: unknown) => error);
        expect(modelAccessError(failure)).toMatchObject({
          code: "TRIAL_RATE_LIMIT",
          resetAt: expected,
        });
        expect(fetch).toHaveBeenCalledOnce();
        expect(cancel).toHaveBeenCalledOnce();
      } finally {
        clock.mockRestore();
      }
    },
  );

  it("keeps personal API rate errors outside the shared trial policy", async () => {
    const fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ error: { message: "personal API limit" } }),
          {
            status: 429,
            headers: {
              "content-type": "application/json",
              "x-ratelimit-reset": "1796083200000",
            },
          },
        ),
    );
    const failure = await generateText({
      model: createModel(connection, { fetch }),
      prompt: "Test",
      maxRetries: 0,
    }).catch((error: unknown) => error);
    expect(modelAccessError(failure)).toBeUndefined();
    expect(failure).toBeInstanceOf(Error);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("passes Qwen thinking options through its native adapter", async () => {
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(body.enable_thinking).toBe(true);
      expect(body.thinking_budget).toBeGreaterThan(0);
      expect(body.reasoningEffort).toBeUndefined();
      return completion();
    });
    await generateText({
      model: createModel(
        {
          ...connection,
          adapter: "alibaba",
          model: "qwen3.7-max",
          profile: { reasoningEffort: "high" },
        },
        { fetch },
      ),
      prompt: "Test",
      maxRetries: 0,
    });
  });
});
