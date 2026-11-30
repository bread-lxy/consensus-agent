import type { FastifyInstance } from "fastify";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { config } from "../src/config.js";
import { Repository } from "../src/db/repository.js";
import { ModelAccess } from "../src/model-access.js";
import { ModelRegistry } from "../src/model-registry.js";
import { TrialBudget } from "../src/trial-budget.js";
import { TrialProvider } from "../src/trial-provider.js";

const name = "consensus_agent_model_test";
const database = new URL(config.DATABASE_URL);
database.pathname = `/${name}`;
let repo: Repository;
let app: FastifyInstance;
let registry: ModelRegistry;
let cookie: string;
let ownerId: string;
const enqueue = vi.fn(async () => {});

beforeAll(async () => {
  if (!["127.0.0.1", "localhost"].includes(database.hostname))
    throw new Error(
      "Model integration test requires a local, disposable PostgreSQL database",
    );
  const adminUrl = new URL(database);
  adminUrl.pathname = "/postgres";
  const admin = new Pool({ connectionString: adminUrl.href });
  try {
    if (
      !(await admin.query("SELECT 1 FROM pg_database WHERE datname=$1", [name]))
        .rowCount
    )
      await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }
  repo = new Repository(database.href);
  await repo.initialize();
  if (
    (await repo.pool.query("SELECT current_database() AS name")).rows[0]
      ?.name !== name
  )
    throw new Error("Unexpected test database");
  await repo.pool.query(
    "TRUNCATE research_events,research_entities,research_tasks,model_providers,app_sessions,app_users,app_settings RESTART IDENTITY CASCADE",
  );
  registry = new ModelRegistry(
    repo,
    "model-integration-only-not-a-real-secret",
  );
  const trial = new TrialProvider(repo, registry, {
    model: "fixture:free",
    dailyRequests: 3,
    dailyTasks: 1,
    maxConcurrent: 1,
    requestsPerMinute: 18,
  });
  const access = new ModelAccess(repo, registry, trial);
  app = await createApp({
    repo,
    origin: "http://localhost:4310",
    modelRegistry: registry,
    modelAccess: access,
    builtinModels: async () => [],
    runtimeStatus: async () => ({ connected: true, ready: false }),
    loginRuntime: async () => ({}),
    enqueue,
    cancel: async () => {},
    proposeStrategy: async () => ({}),
    evaluateStrategy: async () => ({}),
    inspectEvaluation: async () => ({}),
    activateStrategy: async () => ({}),
    mcp: async () => {},
  });
  const response = await app.inject({
    method: "POST",
    url: "/api/auth/setup",
    payload: {
      username: "model-test-owner",
      password: "model-test-password-only",
    },
  });
  expect(response.statusCode).toBe(200);
  ownerId = response.json().user.id;
  cookie = String(response.headers["set-cookie"]).split(";", 1)[0]!;
}, 30000);
afterAll(async () => {
  await app?.close();
  await repo?.close();
});

describe("model configuration HTTP and PostgreSQL", () => {
  it("rejects unavailable Auto before creating a task or enqueuing it", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/research",
      headers: { cookie },
      payload: { question: "公共研究测试", model: { mode: "auto" } },
    });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ code: "AUTO_UNAVAILABLE" });
    expect(await repo.listTasks(ownerId)).toHaveLength(0);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("persists encrypted credentials and capability metadata, then makes the account default usable", async () => {
    const verifiedAt = new Date().toISOString();
    const validate = vi.spyOn(registry, "validate").mockResolvedValue({
      ok: true,
      error: null,
      capabilities: {
        streaming: true,
        toolCalling: true,
        longContext: true,
        vision: false,
        reasoning: true,
      },
      profile: {
        contextWindow: 131072,
        maxOutputTokens: 32768,
        source: "provider",
      },
      verification: {
        status: "passed",
        checkedAt: verifiedAt,
        checks: { streaming: true, toolRoundTrip: true },
      },
    });
    try {
      const saved = await app.inject({
        method: "POST",
        url: "/api/model-providers/validate-and-save",
        headers: { cookie },
        payload: {
          name: "DeepSeek fixture",
          protocol: "openai_compatible",
          adapter: "deepseek",
          baseUrl: "https://api.deepseek.com/v1",
          modelId: "deepseek-chat",
          apiKey: "fixture-secret-never-returned",
        },
      });
      expect(saved.statusCode).toBe(201);
      expect(saved.body).not.toContain("fixture-secret-never-returned");
      const id = saved.json().provider.id;
      const record = (await repo.getModelProvider(ownerId, id))!;
      expect(record.encryptedApiKey).not.toContain(
        "fixture-secret-never-returned",
      );
      expect(record.configuration).toMatchObject({
        adapter: "deepseek",
        profile: { maxOutputTokens: 32768 },
      });
      expect(
        (
          await app.inject({
            method: "PUT",
            url: "/api/model-preferences",
            headers: { cookie },
            payload: { defaultProviderId: id },
          })
        ).statusCode,
      ).toBe(200);
      const catalog = await app.inject({
        method: "GET",
        url: "/api/models",
        headers: { cookie },
      });
      expect(catalog.json().auto).toMatchObject({
        available: true,
        source: "custom",
        providerId: id,
      });
      expect(catalog.body).not.toContain("fixture-secret-never-returned");
      const started = await app.inject({
        method: "POST",
        url: "/api/research",
        headers: { cookie },
        payload: { question: "公共研究测试", model: { mode: "auto" } },
      });
      expect(started.statusCode).toBe(201);
      expect(enqueue).toHaveBeenCalledTimes(1);
    } finally {
      validate.mockRestore();
    }
  });

  it("coordinates configured trial slots and request debits across PostgreSQL connections", async () => {
    const second = new Repository(database.href);
    try {
      const limits = {
        dailyRequests: 3,
        dailyTasks: 5,
        maxConcurrent: 2,
        requestsPerMinute: 60,
      };
      const a = new TrialBudget(repo, limits),
        b = new TrialBudget(second, limits);
      const tasks = ["one", "two", "three"];
      const results = await Promise.allSettled([
        a.consume("one"),
        b.consume("two"),
        a.consume("three"),
      ]);
      expect(
        results.filter((item) => item.status === "fulfilled"),
      ).toHaveLength(2);
      expect(results.find((item) => item.status === "rejected")).toMatchObject({
        reason: { code: "TRIAL_BUSY" },
      });
      const admitted =
        tasks[results.findIndex((item) => item.status === "fulfilled")]!;
      await b.release(admitted);
      await a.consume("four");
      expect(await b.status()).toMatchObject({ remainingRequests: 0 });
      await expect(b.consume("four")).rejects.toMatchObject({
        code: "TRIAL_QUOTA_EXHAUSTED",
      });
    } finally {
      await second.close();
    }
  });
});
