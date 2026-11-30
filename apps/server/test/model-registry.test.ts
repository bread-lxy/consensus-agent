import type { ModelProviderInput } from "@consensus/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelProviderRecord, Repository } from "../src/db/repository.js";
import { ModelRegistry } from "../src/model-registry.js";

vi.mock("../src/runtime/model-network.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/model-network.js")>()),
  createModelFetch:
    (options?: { beforeRequest?: () => Promise<void> }) =>
    async (...args: Parameters<typeof fetch>) => {
      await options?.beforeRequest?.();
      return fetch(...args);
    },
}));

const input: ModelProviderInput = {
  protocol: "openai_compatible",
  adapter: "generic",
  name: "Test provider",
  baseUrl: "https://example.com/v1",
  fullUrl: false,
  modelId: "fixture-model",
  apiKey: "test-secret-never-return",
  enabled: true,
};

function memoryRepository() {
  const records = new Map<string, ModelProviderRecord>();
  return {
    insertModelProvider: vi.fn(async (row: ModelProviderRecord) => {
      records.set(row.id, structuredClone(row));
      return structuredClone(row);
    }),
    getModelProvider: vi.fn(async (ownerId: string, id: string) => {
      const row = records.get(id);
      return row?.ownerId === ownerId ? structuredClone(row) : undefined;
    }),
    listModelProviders: vi.fn(async (ownerId: string) =>
      [...records.values()]
        .filter((row) => row.ownerId === ownerId)
        .map((row) => structuredClone(row)),
    ),
    updateModelProvider: vi.fn(
      async (
        ownerId: string,
        id: string,
        patch: Partial<ModelProviderRecord>,
      ) => {
        const row = records.get(id);
        if (!row || row.ownerId !== ownerId) throw new Error("missing");
        const updated = { ...row, ...patch };
        records.set(id, updated);
        return structuredClone(updated);
      },
    ),
    deleteModelProvider: vi.fn(),
  };
}

function sse(deltas: Record<string, unknown>[], reason = "stop") {
  return new Response(
    [
      ...deltas.map(
        (delta) =>
          `data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture-model", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`,
      ),
      `data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture-model", choices: [{ index: 0, delta: {}, finish_reason: reason }] })}\n\n`,
      "data: [DONE]\n\n",
    ].join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

function successfulTransport(requests: Record<string, unknown>[] = []) {
  return vi.fn(async (_url: unknown, init?: RequestInit) => {
    if (init?.method === "GET") return Response.json({ data: [] });
    const request = JSON.parse(String(init?.body));
    requests.push(request);
    const toolResult = request.messages.find(
      (message: { role: string }) => message.role === "tool",
    );
    if (toolResult)
      return sse([{ content: JSON.parse(toolResult.content).receipt }]);
    const user = request.messages.find(
      (message: { role: string }) => message.role === "user",
    );
    const challenge = String(user.content).match(/value "([a-f0-9]+)"/)?.[1];
    return sse(
      [
        {
          tool_calls: [
            {
              index: 0,
              id: "call_probe",
              type: "function",
              function: { name: "probe_tool", arguments: "" },
            },
          ],
        },
        {
          tool_calls: [
            {
              index: 0,
              function: { arguments: JSON.stringify({ value: challenge }) },
            },
          ],
        },
      ],
      "tool_calls",
    );
  });
}

afterEach(() => vi.unstubAllGlobals());

describe("model registry verification", () => {
  it("verifies a real streamed tool round trip without requiring unknown context limits", async () => {
    const requests: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", successfulTransport(requests));
    const registry = new ModelRegistry(
      memoryRepository() as unknown as Repository,
      "x".repeat(40),
    );
    const beforeRequest = vi.fn(async () => {});
    const result = await registry.validate(input, { beforeRequest });
    expect(result.error).toBeNull();
    expect(result.ok).toBe(true);
    expect(result.capabilities).toMatchObject({
      streaming: true,
      toolCalling: true,
      longContext: false,
    });
    expect(result.verification.checks.toolRoundTrip).toBe(true);
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({
      tool_choice: "auto",
      max_tokens: 4096,
    });
    expect(beforeRequest).toHaveBeenCalledTimes(2);
  });

  it("rejects empty streams and text pretending to call a tool", async () => {
    const registry = new ModelRegistry(
      memoryRepository() as unknown as Repository,
      "x".repeat(40),
    );
    for (const response of [
      () => sse([]),
      () => sse([{ content: "tool_calls: probe_tool succeeded" }]),
    ]) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url, init) =>
          init?.method === "GET" ? Response.json({ data: [] }) : response(),
        ),
      );
      const result = await registry.validate(input);
      expect(result.ok).toBe(false);
      expect(result.capabilities.toolCalling).toBe(false);
      expect(result.verification.status).toBe("failed");
    }
  });

  it("reports output truncation separately from unsupported tools", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url, init) =>
        init?.method === "GET"
          ? Response.json({ data: [] })
          : sse([{ content: "Partial" }], "length"),
      ),
    );
    const registry = new ModelRegistry(
      memoryRepository() as unknown as Repository,
      "x".repeat(40),
    );
    const result = await registry.validate({
      ...input,
      profile: { maxOutputTokens: 32 },
    });
    expect(result.error).toContain("32 个输出 Token");
    expect(result.profile.features?.toolCalling).toBe("unknown");
  });

  it("clears saved advanced options when an empty profile is submitted", async () => {
    vi.stubGlobal("fetch", successfulTransport());
    const registry = new ModelRegistry(
      memoryRepository() as unknown as Repository,
      "x".repeat(40),
    );
    const saved = await registry.validateAndSave("alice", {
      ...input,
      profile: { tokenParameter: "max_completion_tokens" },
    });
    expect(saved.provider.profile?.tokenParameter).toBe(
      "max_completion_tokens",
    );
    const updated = await registry.update("alice", saved.provider.id, {
      profile: {},
    });
    expect(updated.profile?.tokenParameter).toBeUndefined();
    expect(updated.status).toBe("available");
  });

  it("encrypts account-owned keys and cannot revive failed verification by toggling enabled", async () => {
    vi.stubGlobal("fetch", successfulTransport());
    const repo = memoryRepository();
    const registry = new ModelRegistry(
      repo as unknown as Repository,
      "x".repeat(40),
    );
    const saved = await registry.validateAndSave("alice", input);
    expect(JSON.stringify(saved)).not.toContain(input.apiKey);
    const storedKey =
      repo.insertModelProvider.mock.calls[0]?.[0].encryptedApiKey;
    expect(storedKey).toBeTypeOf("string");
    expect(storedKey).not.toContain(input.apiKey);
    expect(await registry.apiKey("alice", saved.provider.id)).toBe(
      input.apiKey,
    );
    expect(await registry.apiKey("bob", saved.provider.id)).toBeNull();
    expect(await registry.listProviders("bob")).toEqual([]);
    const validation = vi.spyOn(registry, "validate");
    await registry.update("alice", saved.provider.id, {
      name: "Renamed",
      displayName: "New label",
    });
    expect(validation).not.toHaveBeenCalled();
    validation.mockResolvedValue({
      ...saved.test,
      ok: false,
      error: "HTTP 401",
      capabilities: { ...saved.test.capabilities, toolCalling: false },
      verification: {
        status: "failed",
        checkedAt: new Date().toISOString(),
        error: "HTTP 401",
        checks: { streaming: false, toolRoundTrip: false },
      },
    });
    await registry.retest("alice", saved.provider.id);
    await registry.setEnabled("alice", saved.provider.id, false);
    expect(
      (await registry.setEnabled("alice", saved.provider.id, true)).status,
    ).toBe("verification_failed");
    await registry.update("alice", saved.provider.id, { enabled: false });
    expect(
      (await registry.update("alice", saved.provider.id, { enabled: true }))
        .status,
    ).toBe("verification_failed");
  });
});
