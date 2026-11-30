import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Repository } from "../src/db/repository.js";
import type { ModelRegistry } from "../src/model-registry.js";
import type { TrialBudgetOptions } from "../src/trial-budget.js";
import { MemoryRepository } from "./domain-fixtures.js";

const request = vi.hoisted(() => vi.fn());
vi.mock("../src/runtime/model-network.js", () => ({
  createModelFetch: () => request,
}));

import { TrialProvider } from "../src/trial-provider.js";

beforeEach(() => {
  request.mockReset();
  request.mockImplementation(
    async (url: string) =>
      new Response(
        JSON.stringify(
          url.endsWith("/key")
            ? { data: { free_model_daily_requests: { remaining: 50 } } }
            : {
                data: [
                  {
                    id: "approved:free",
                    pricing: { prompt: "0", completion: "0", request: "0" },
                    supported_parameters: ["tools", "reasoning"],
                    context_length: 131072,
                    top_provider: { max_completion_tokens: 32768 },
                  },
                ],
              },
        ),
        { status: 200 },
      ),
  );
});

function fixture(
  apiKey?: string,
  model = "approved:free",
  limits: Partial<TrialBudgetOptions> = {},
) {
  const repo = new MemoryRepository();
  const validate = vi.fn(async (input, options) => {
    await options.beforeRequest();
    await options.beforeRequest();
    return { ok: true, error: null, profile: input.profile };
  });
  const trial = new TrialProvider(
    repo as unknown as Repository,
    { validate } as unknown as ModelRegistry,
    {
      apiKey,
      model,
      dailyRequests: 45,
      dailyTasks: 1,
      maxConcurrent: 1,
      requestsPerMinute: 18,
      ...limits,
    },
  );
  return { trial, validate, repo };
}

describe("platform trial activation", () => {
  it("applies administrator task limits while respecting the actual provider allowance", async () => {
    const { trial } = fixture("test-key", "approved:free", {
      dailyRequests: 1000,
      dailyTasks: 10,
      maxConcurrent: 2,
      requestsPerMinute: 60,
    });
    await trial.refresh();
    // The provider reports 50 requests; activation consumed two.
    expect(await trial.status("alice")).toMatchObject({
      remainingRequests: 48,
      remainingTasks: 10,
    });
    const first = await trial.connection("alice", "first");
    const second = await trial.connection("alice", "second");
    const third = await trial.connection("alice", "third");
    await first.beforeRequest();
    await second.beforeRequest();
    await expect(third.beforeRequest()).rejects.toMatchObject({
      code: "TRIAL_BUSY",
    });
    await trial.budget.release("first");
    await third.beforeRequest();
    expect(await trial.status("alice")).toMatchObject({
      remainingRequests: 45,
      remainingTasks: 7,
    });
  });

  it("is unavailable without an administrator key and does not make inference requests", async () => {
    const { trial } = fixture();
    await trial.refresh();
    expect(await trial.status()).toMatchObject({ available: false });
    expect(request).not.toHaveBeenCalled();
  });

  it("gives recovered tasks a retry time while initial verification is pending", async () => {
    const { trial } = fixture("test-key");
    await expect(trial.connection("alice", "saved-task")).rejects.toMatchObject(
      { code: "TRIAL_UNAVAILABLE", resetAt: expect.any(String) },
    );
    await trial.refresh();
    expect(await trial.status()).toMatchObject({
      available: true,
      remainingRequests: 43,
    });
    const connection = await trial.connection("alice", "saved-task");
    expect(connection).toMatchObject({
      model: "approved:free",
      freeOnly: true,
      profile: { maxOutputTokens: 32768 },
    });
    await connection.beforeRequest();
    expect(await trial.status()).toMatchObject({ remainingRequests: 42 });
  });

  it("rejects paid identifiers and nonzero pricing before enabling a trial", async () => {
    const paid = fixture("test-key", "paid-model");
    await paid.trial.refresh();
    expect(paid.validate).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    const overpriced = fixture("test-key");
    request.mockImplementation(
      async (url: string) =>
        new Response(
          JSON.stringify(
            url.endsWith("/key")
              ? { data: {} }
              : {
                  data: [
                    {
                      id: "approved:free",
                      pricing: { prompt: "0", completion: "0.1" },
                      supported_parameters: ["tools"],
                    },
                  ],
                },
          ),
        ),
    );
    await overpriced.trial.refresh();
    expect(await overpriced.trial.status()).toMatchObject({ available: false });
    expect(overpriced.validate).not.toHaveBeenCalled();
  });
});
