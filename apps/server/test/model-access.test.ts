import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { CodexConnectorBroker } from "../src/codex-connector/broker.js";
import type { Repository } from "../src/db/repository.js";
import { ModelAccess } from "../src/model-access.js";
import type { ModelRegistry } from "../src/model-registry.js";
import type { TrialProvider } from "../src/trial-provider.js";
import { MemoryRepository } from "./domain-fixtures.js";

function fixture() {
  const repo = new MemoryRepository();
  const getProvider = vi.fn(async (_owner: string, id: string) => ({
    id,
    modelId: id + "-model",
    displayName: id,
    protocol: "openai_compatible",
    baseUrl: "https://provider.example/v1",
    fullUrl: false,
    enabled: true,
    status: "available",
    capabilities: { toolCalling: true },
    configuration: { adapter: "deepseek", profile: { maxOutputTokens: 32768 } },
  }));
  const registry = {
    getProvider,
    assertSelectable: vi.fn(),
    apiKey: vi.fn(async () => "fixture-only"),
  } as unknown as ModelRegistry;
  const trial = {
    status: vi.fn(async () => ({
      available: true,
      source: "trial",
      providerId: "platform-trial",
      modelId: "free-model:free",
      displayName: "Free model",
      message: "free trial",
    })),
    budget: { admit: vi.fn() },
    connection: vi.fn(async () => ({
      providerId: "platform-trial",
      model: "free-model:free",
      apiKey: "trial-only",
    })),
  };
  const access = new ModelAccess(
    repo as unknown as Repository,
    registry,
    trial as unknown as TrialProvider,
  );
  return { repo, registry, trial, access, getProvider };
}

describe("account model selection", () => {
  it("prefers the chosen account model, pins it to a task and passes its adapter/profile", async () => {
    const { repo, access, trial } = fixture();
    const ownerId = randomUUID();
    await access.setDefault(ownerId, "a");
    expect(await access.auto(ownerId)).toMatchObject({
      available: true,
      source: "custom",
      providerId: "a",
    });
    const task = await repo.createTask(
      { question: "test", language: "zh" },
      { ownerId, modelSelection: { mode: "auto" } },
    );
    await access.bind(task);
    await access.setDefault(ownerId, "b");
    const saved = (await repo.getTask(task.id))!;
    expect(await access.connection(saved)).toMatchObject({
      providerId: "a",
      model: "a-model",
      adapter: "deepseek",
      profile: { maxOutputTokens: 32768 },
    });
    expect(trial.connection).not.toHaveBeenCalled();
  });

  it("uses the trial only without an account default and does not silently replace a broken default", async () => {
    const { access, getProvider, trial } = fixture();
    expect(await access.auto("alice")).toMatchObject({ source: "trial" });
    await access.setDefault("alice", "a");
    getProvider.mockResolvedValueOnce(null as never);
    expect(await access.auto("alice")).toMatchObject({
      available: false,
      source: "custom",
    });
    expect(trial.status).toHaveBeenCalledTimes(1);
    await access.setDefault("alice", null);
    expect(await access.auto("alice")).toMatchObject({ source: "trial" });
  });

  it("keeps preferences account-scoped and rejects a non-owned default", async () => {
    const { access, getProvider } = fixture();
    await access.setDefault("alice", "a");
    expect(await access.preferences("bob")).toEqual({
      defaultProviderId: null,
    });
    getProvider.mockResolvedValueOnce(null as never);
    await expect(access.setDefault("bob", "a")).rejects.toMatchObject({
      statusCode: 422,
    });
    expect(getProvider).toHaveBeenLastCalledWith("bob", "a");
  });

  it("changes a pinned model only after an explicit task selection", async () => {
    const { repo, access } = fixture();
    const task = await repo.createTask(
      { question: "test", language: "zh" },
      { ownerId: randomUUID(), modelSelection: { mode: "auto" } },
    );
    await access.bind(task);
    await repo.updateTask(task.id, {
      modelSelection: {
        mode: "explicit",
        source: "custom",
        providerId: "own",
        modelId: "own-model",
      },
    });
    expect(
      await access.connection((await repo.getTask(task.id))!),
    ).toMatchObject({ providerId: "own", apiKey: "fixture-only" });
  });
});

describe("account Codex model selection", () => {
  it("binds the paired account runtime without touching API credentials or trial quota", async () => {
    const { repo, registry, trial } = fixture();
    const ownerId = randomUUID();
    const providerId = "codex:" + randomUUID();
    const codex = { assertSelectable: vi.fn(async () => undefined) };
    const access = new ModelAccess(
      repo as unknown as Repository,
      registry,
      trial as unknown as TrialProvider,
      undefined,
      codex as unknown as CodexConnectorBroker,
    );
    const selection = {
      mode: "explicit" as const,
      source: "builtin" as const,
      providerId,
      modelId: "gpt-6-sol",
    };
    const task = await repo.createTask(
      { question: "Codex binding test", language: "zh" },
      { ownerId, modelSelection: selection },
    );
    await access.assertSelectable(ownerId, selection, task.id);
    expect(await access.bind(task)).toMatchObject({
      source: "codex",
      providerId,
      modelId: "gpt-6-sol",
    });
    expect(codex.assertSelectable).toHaveBeenCalledWith(
      ownerId,
      providerId,
      "gpt-6-sol",
    );
    await expect(
      access.connection((await repo.getTask(task.id))!),
    ).rejects.toThrow("Codex");
    expect(registry.apiKey).not.toHaveBeenCalled();
    expect(trial.connection).not.toHaveBeenCalled();
    expect(trial.budget.admit).not.toHaveBeenCalled();
  });
  it("rejects an offline connector without substituting a different model", async () => {
    const { repo, registry, trial } = fixture();
    const codex = {
      assertSelectable: vi.fn(async () => {
        throw new Error("connector offline");
      }),
    };
    const access = new ModelAccess(
      repo as unknown as Repository,
      registry,
      trial as unknown as TrialProvider,
      undefined,
      codex as unknown as CodexConnectorBroker,
    );
    await expect(
      access.assertSelectable(randomUUID(), {
        mode: "explicit",
        source: "builtin",
        providerId: "codex:" + randomUUID(),
        modelId: "gpt-6-sol",
      }),
    ).rejects.toThrow("connector offline");
    expect(registry.apiKey).not.toHaveBeenCalled();
    expect(trial.connection).not.toHaveBeenCalled();
  });
});
