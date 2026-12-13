import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { KeyCipher } from "../../src/models/crypto.js";
import { ModelRepository } from "../../src/models/repository.js";
import { ModelService } from "../../src/models/service.js";
import { createSession } from "../../src/agent.js";
import { draft, ownerA, ownerB, modelServer } from "../fixtures/model-server.js";

const connectionString = process.env.TEST_DATABASE_URL;
if (!connectionString || !new URL(connectionString).pathname.endsWith("_test")) {
  throw new Error("请设置独立测试库 TEST_DATABASE_URL，数据库名称必须以 _test 结尾。");
}
const schema = "pi_test_" + randomUUID().replaceAll("-", "");
const admin = new Pool({ connectionString });
const pool = new Pool({ connectionString, options: "-c search_path=" + schema, max: 8 });
const repo = new ModelRepository(pool);
const cipher = new KeyCipher(randomBytes(32).toString("base64"));
const server = modelServer();
const service = new ModelService(repo, cipher, { network: server.network });
before(async () => {
  await admin.query("CREATE SCHEMA " + schema);
  const client = await pool.connect();
  try {
    const sql = await readFile(new URL("../../migrations/001_models.sql", import.meta.url), "utf8");
    await client.query(sql);
    await client.query(sql); // idempotent migration
  } finally { client.release(); }
});
after(async () => {
  await pool.end();
  await admin.query("DROP SCHEMA " + schema + " CASCADE");
  await admin.end();
});

test("真实 PostgreSQL 保存密文、用户隔离、更新保留 Key、编辑冲突及默认选择", async () => {
  const first = await service.saveConnection(ownerA, draft);
  assert.equal(first.keyConfigured, true);
  assert.ok(!JSON.stringify(first).includes("test-key-a"));
  assert.ok(!("encryptedKey" in first));
  const stored = await repo.get(ownerA, first.id);
  assert.ok(stored && !JSON.stringify(stored).includes("test-key-a"));
  assert.equal((await service.listConnections(ownerB)).length, 0);
  await assert.rejects(service.resolveSelection(ownerB, { mode: "explicit", connectionId: first.id }), { code: "MODEL_NOT_FOUND" });
  await assert.rejects(service.deleteConnection(ownerB, first.id), { code: "MODEL_NOT_FOUND" });
  await assert.rejects(service.setDefaultConnection(ownerB, first.id), { code: "MODEL_UNAVAILABLE" });
  await assert.rejects(service.saveConnection(ownerB, draft, { connectionId: first.id, expectedUpdatedAt: first.updatedAt }), { code: "MODEL_NOT_FOUND" });

  await service.setDefaultConnection(ownerA, first.id);
  const running = await service.resolveSelection(ownerA, { mode: "auto" });
  const updated = await service.saveConnection(ownerA, { ...draft, apiKey: undefined, name: "Updated" },
    { connectionId: first.id, expectedUpdatedAt: first.updatedAt });
  assert.notEqual(updated.updatedAt, first.updatedAt);
  assert.equal((await service.resolveSelection(ownerA, { mode: "auto" })).apiKey, "test-key-a");
  assert.equal(running.connection.name, "Mock model");
  await assert.rejects(service.saveConnection(ownerA, draft, { connectionId: first.id, expectedUpdatedAt: first.updatedAt }), { code: "MODEL_EDIT_CONFLICT" });

  server.state.noTools = true;
  await assert.rejects(service.saveConnection(ownerA, { ...draft, apiKey: "replacement" },
    { connectionId: first.id, expectedUpdatedAt: updated.updatedAt }), { code: "MODEL_VERIFICATION_FAILED" });
  server.state.noTools = false;
  assert.equal((await service.resolveSelection(ownerA, { mode: "auto" })).apiKey, "test-key-a");
  await service.deleteConnection(ownerA, first.id);
  assert.equal(await service.getDefaultConnection(ownerA), null);
  await assert.rejects(service.resolveSelection(ownerA, { mode: "auto" }), { code: "TRIAL_NOT_CONFIGURED" });
});

test("真实并发编辑只能成功一次；禁用默认模型不改用平台", async () => {
  const connection = await service.saveConnection(ownerA, draft);
  const options = { connectionId: connection.id, expectedUpdatedAt: connection.updatedAt };
  const results = await Promise.allSettled([
    service.saveConnection(ownerA, { ...draft, name: "left" }, options),
    service.saveConnection(ownerA, { ...draft, name: "right" }, options),
  ]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  await service.setDefaultConnection(ownerA, connection.id);
  const latest = (await service.listConnections(ownerA)).find(c => c.id === connection.id)!;
  await service.saveConnection(ownerA, { ...draft, enabled: false }, { connectionId: latest.id, expectedUpdatedAt: latest.updatedAt });
  await assert.rejects(service.resolveSelection(ownerA, { mode: "auto" }), { code: "MODEL_UNAVAILABLE" });
  await service.deleteConnection(ownerA, connection.id);
});

test("模型发现不要求已知容量，完整 URL 和不支持的目录允许手动输入", async () => {
  const input = { source: "custom" as const, api: "openai-completions" as const, baseUrl: "https://model.example/v1", apiKey: "discovery-key" };
  const found = await service.discoverModels(ownerA, input);
  assert.equal(found.models[0]?.id, "mock:free");
  assert.equal(found.models[0]?.profile.contextWindow, 128000);
  const manual = await service.discoverModels(ownerA, { ...input, fullUrl: true });
  assert.equal(manual.models.length, 0);
  server.state.discoveryStatus = 404;
  assert.equal((await service.discoverModels(ownerA, input)).models.length, 0);
  server.state.discoveryStatus = 200;
});

test("数据库并发额度包含最近60秒和UTC每日计数，重建服务后不重置", async () => {
  await pool.query("DELETE FROM trial_requests");
  const config = { apiKey: "trial-key", modelId: "mock:free", dailyRequests: 3, requestsPerMinute: 2 };
  const results = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => repo.consumeTrial(i % 2 ? ownerA : ownerB, config)));
  assert.equal(results.filter(r => r.status === "fulfilled").length, 2);
  await assert.rejects(new ModelRepository(pool).consumeTrial(ownerA, config), { code: "TRIAL_QUOTA_EXCEEDED" });
  await pool.query("UPDATE trial_requests SET requested_at=clock_timestamp()-interval '61 seconds'");
  // Use a day limit of 2 and rows at today's UTC start for deterministic midnight behavior.
  await pool.query("UPDATE trial_requests SET requested_at=date_trunc('day',clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'");
  await assert.rejects(repo.consumeTrial(ownerA, { ...config, dailyRequests: 2, requestsPerMinute: 100 }), { code: "TRIAL_QUOTA_EXCEEDED" });
});

test("平台模型实时价格检查、工具验证、请求价格约束及扣减", async () => {
  await pool.query("DELETE FROM trial_requests");
  const mock = modelServer();
  const trial = new ModelService(repo, cipher, {
    network: mock.network,
    trial: { apiKey: "trial-key", modelId: "mock:free", dailyRequests: 10, requestsPerMinute: 10 },
  });
  const selected = await trial.resolveSelection(ownerB, { mode: "auto" });
  const session = await createSession(selected, { network: mock.network });
  try { await session.prompt("hello"); } finally { session.dispose(); }
  const count = await pool.query("SELECT count(*)::int AS count FROM trial_requests");
  assert.equal(count.rows[0].count, 3); // two verification requests, one actual prompt
  for (const request of mock.requests.filter(r => r.body.model)) {
    assert.equal(request.body.model, "mock:free");
    assert.equal(request.body.provider.allow_fallbacks, false);
    assert.deepEqual(request.body.plugins, []);
    assert.deepEqual(request.body.provider.max_price, { prompt: 0, completion: 0, request: 0 });
  }
  mock.state.price = "0.001";
  await assert.rejects(trial.resolveSelection(ownerB, { mode: "auto" }), { code: "TRIAL_UNAVAILABLE" });
});

test("数据库失效时无法保存配置或取得平台调用额度", async () => {
  const closed = new Pool({ connectionString });
  await closed.end();
  const broken = new ModelRepository(closed);
  await assert.rejects(broken.list(ownerA), { code: "MODEL_DATABASE_ERROR" });
  await assert.rejects(broken.consumeTrial(ownerA, {
    apiKey: "trial-key", modelId: "mock:free", dailyRequests: 10, requestsPerMinute: 10,
  }), { code: "MODEL_DATABASE_ERROR" });
});


test("启停保存不请求模型，保留密钥和验证时间，并检查账户和版本", async () => {
  const connection = await service.saveConnection(ownerA, { ...draft, profile: { ...draft.profile, thinkingLevel: "low" } });
  await service.setDefaultConnection(ownerA, connection.id);
  const requests = server.requests.length;
  const disabled = await service.setConnectionEnabled(ownerA, connection.id, { enabled: false, expectedUpdatedAt: connection.updatedAt });
  assert.equal(disabled.enabled, false); assert.equal(disabled.verifiedAt, connection.verifiedAt);
  assert.equal(server.requests.length, requests); assert.equal(disabled.profile.thinkingLevel, "low");
  assert.equal((await service.autoStatus(ownerA)).available, false);
  await assert.rejects(service.setConnectionEnabled(ownerB, connection.id, { enabled: true, expectedUpdatedAt: disabled.updatedAt }), { code: "MODEL_NOT_FOUND" });
  await assert.rejects(service.setConnectionEnabled(ownerA, connection.id, { enabled: true, expectedUpdatedAt: connection.updatedAt }), { code: "MODEL_EDIT_CONFLICT" });
  const enabled = await service.setConnectionEnabled(ownerA, connection.id, { enabled: true, expectedUpdatedAt: disabled.updatedAt });
  assert.equal(enabled.enabled, true); assert.equal(server.requests.length, requests);
  assert.equal((await service.autoStatus(ownerA)).source, "personal");
  assert.equal((await service.resolveSelection(ownerA, { mode: "auto" })).apiKey, "test-key-a");
  await service.deleteConnection(ownerA, connection.id);
});

test("Auto 额度只读并显示平台共享余额和重置时间", async () => {
  await pool.query("DELETE FROM trial_requests");
  const config = { apiKey: "trial-key", modelId: "mock:free", dailyRequests: 3, requestsPerMinute: 2 };
  const mock = modelServer(), trial = new ModelService(repo, cipher, { trial: config, network: mock.network });
  await repo.consumeTrial(ownerA, config);
  const first = await trial.autoStatus(ownerB), second = await trial.autoStatus(ownerA);
  assert.equal(first.source, "trial"); assert.equal(first.available, true);
  assert.ok("remainingRequests" in first); assert.equal(first.remainingRequests, 2);
  assert.equal(first.remainingMinuteRequests, 1); assert.ok(Number.isFinite(Date.parse(first.resetAt)));
  assert.equal(second.source, "trial"); assert.equal(mock.requests.length, 0);
  assert.equal((await pool.query("SELECT count(*)::int AS count FROM trial_requests")).rows[0].count, 1);
  await repo.consumeTrial(ownerB, config); assert.equal((await trial.autoStatus(ownerA)).available, false);
});
