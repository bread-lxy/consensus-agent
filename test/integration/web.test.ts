import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { PostgresWebStore, type WebRequest } from "../../src/web/store.js";
import { PostgresSessionStore } from "../../src/sessions/postgres.js";
import { ResearchSessionService } from "../../src/sessions/service.js";
import { MemoryFileStore } from "../../src/research/file-store.js";
import { ModelService } from "../../src/models/service.js";
import { ModelRepository } from "../../src/models/repository.js";
import { KeyCipher } from "../../src/models/crypto.js";
import { defaultResearchLimits } from "../../src/research/limits.js";
import { createWebApp } from "../../src/web/app.js";
import { startWebServer } from "../../src/web/index.js";
import { ApiError, ConsensusClient, type WebEvent } from "@consensus/web-client";
import { draft, modelServer, ownerA, ownerB } from "../fixtures/model-server.js";

const connectionString = process.env.TEST_DATABASE_URL;
if (!connectionString || !new URL(connectionString).pathname.endsWith("_test")) throw new Error("Web 数据库测试必须使用独立的 TEST_DATABASE_URL，名称以 _test 结尾。");
const schema = "pi_web_test_" + randomUUID().replaceAll("-", "");
const admin = new Pool({ connectionString }), pool = new Pool({ connectionString, options: "-c search_path=" + schema, max: 12, query_timeout: 10000 });
const sessions = new PostgresSessionStore(pool), server = modelServer(), cipher = new KeyCipher(randomBytes(32).toString("base64"));
const models = new ModelService(new ModelRepository(pool), cipher, { network: server.network });
before(async () => {
  await admin.query("CREATE SCHEMA " + schema);
  for (const file of ["001_models.sql", "002_research_sessions.sql", "003_web.sql", "003_web.sql", "004_web_product.sql", "005_web_research_start.sql"]) await pool.query(await readFile(new URL("../../migrations/" + file, import.meta.url), "utf8"));
});
after(async () => { await pool.end(); await admin.query("DROP SCHEMA " + schema + " CASCADE"); await admin.end(); });

test("PostgreSQL：请求原子登记、用户隔离、进程实例锁与中断标记", async () => {
  const first = new PostgresWebStore(pool), second = new PostgresWebStore(pool);
  const scope = { ownerId: ownerA, sessionId: randomUUID() };
  await sessions.create({ scope, limits: defaultResearchLimits, researchContext: {} });
  try {
    await first.start();
    await assert.rejects(second.start(), { code: "WEB_INSTANCE_BUSY" });
    await first.bind(scope, { source: "personal", connectionId: randomUUID(), providerId: "test", modelId: "mock", identity: "hash" });
    assert.equal(await first.binding({ ...scope, ownerId: ownerB }), undefined);
    const request: WebRequest = { ...scope, requestId: randomUUID(), fingerprint: "content", kind: "chat", status: "active" };
    const claimed = await Promise.all([first.claim(request), first.claim(request)]);
    assert.equal(claimed.filter(result => result.created).length, 1);
    await assert.rejects(first.claim({ ...request, requestId: randomUUID() }), { code: "SESSION_BUSY" });
    assert.equal(await first.request({ ...scope, ownerId: ownerB }, request.requestId), undefined);
    const run = { id: randomUUID(), prompt: "saved", status: "running" as const, startedAt: new Date().toISOString(), used: { modelRequests: 2, toolCalls: 0, calculations: 0 }, limits: {}, hardLimits: {} };
    const lease = await sessions.acquire(scope); await sessions.run(scope, lease.token, run); await lease.release();
    await first.close(); await second.start();
    assert.equal((await second.request(scope, request.requestId))?.status, "interrupted");
    assert.equal((await sessions.load(scope))?.run?.status, "running"); // 启动 Web 不会自动执行或改写 Agent。
    await second.claim({ ...request, requestId: randomUUID() });
  } finally { await first.close(); await second.close(); }
});

test("真实 PostgreSQL + HTTP：保存后重新启动，默认模型改变不影响绑定及幂等结果", async () => {
  const connection = await models.saveConnection(ownerA, draft);
  await models.setDefaultConnection(ownerA, connection.id);
  const research = new ResearchSessionService({ store: sessions, files: new MemoryFileStore(), network: server.network });
  const store = new PostgresWebStore(pool); await store.start();
  const web = await createWebApp({ authenticate: () => ({ ownerId: ownerA }), models, research, store });
  const address = await web.app.listen({ host: "127.0.0.1", port: 0 });
  const client = new ConsensusClient({ baseUrl: address + "/api/v2" });
  const session = await client.createSession({ selection: { mode: "auto" } }), requestId = randomUUID();
  try {
    const response: WebEvent[] = [];
    for await (const event of client.chat({ sessionId: session.sessionId, requestId, message: "保存消息" })) response.push(event);
    assert.equal((await store.request({ ownerId: ownerA, sessionId: session.sessionId }, requestId))?.status, "completed");
    assert.equal(response.at(-1)?.body.type, "done");
  } finally { await web.app.close(); await research.close(); await store.close(); }
  const alternative = await models.saveConnection(ownerA, { ...draft, name: "new default", modelId: "different" }); await models.setDefaultConnection(ownerA, alternative.id);
  const resumedStore = new PostgresWebStore(pool); await resumedStore.start();
  const resumedResearch = new ResearchSessionService({ store: sessions, files: new MemoryFileStore(), network: server.network });
  const resumed = await createWebApp({ authenticate: () => ({ ownerId: ownerA }), models, research: resumedResearch, store: resumedStore });
  const resumedAddress = await resumed.app.listen({ host: "127.0.0.1", port: 0 }), resumedClient = new ConsensusClient({ baseUrl: resumedAddress + "/api/v2" });
  try {
    const calls = server.requests.length;
    for await (const _event of resumedClient.chat({ sessionId: session.sessionId, requestId, message: "保存消息" })) {}
    assert.equal(server.requests.length, calls);
    for await (const _event of resumedClient.chat({ sessionId: session.sessionId, requestId: randomUUID(), message: "继续消息" })) {}
    assert.equal(server.requests.at(-1)?.body.model, "mock");
    assert.ok((await resumedClient.messages(session.sessionId)).length >= 4);
    await models.saveConnection(ownerA, { ...draft, modelId: "changed" }, { connectionId: connection.id, expectedUpdatedAt: connection.updatedAt });
    await assert.rejects(async () => { for await (const _event of resumedClient.chat({ sessionId: session.sessionId, requestId: randomUUID(), message: "cannot run" })) {} },
      (error: unknown) => error instanceof ApiError && error.body.code === "MODEL_BINDING_CHANGED");
  } finally { await resumed.app.close(); await resumedResearch.close(); await resumedStore.close(); }
});

test("已绑定的平台体验模型独立于后续默认连接，仍验证模型与免费额度", async () => {
  const trial = new ModelService(new ModelRepository(pool), cipher, { network: server.network,
    trial: { apiKey: "trial-test-key", modelId: "mock:free", dailyRequests: 5, requestsPerMinute: 5 } });
  const chosen = await trial.resolveBoundTrial(ownerA, "mock:free");
  assert.equal(chosen.source, "trial"); await chosen.beforeRequest!();
  await assert.rejects(trial.resolveBoundTrial(ownerA, "old-model"), { code: "MODEL_BINDING_CHANGED" });
});

test("数据库执行锁连接断开会发出关闭信号，其他实例取得锁后标记中断", async () => {
  const store = new PostgresWebStore(pool), next = new PostgresWebStore(pool);
  try {
    await store.start();
    const lease = await admin.query<{ pid: number }>("SELECT pid FROM pg_locks WHERE locktype='advisory' AND classid=58217 AND objid=2 AND granted");
    assert.equal(lease.rows.length, 1);
    const lost = new Promise<void>(resolve => store.signal.addEventListener("abort", () => resolve(), { once: true }));
    await admin.query("SELECT pg_terminate_backend($1)", [lease.rows[0]!.pid]);
    await lost; assert.equal(store.signal.aborted, true);
    await assert.rejects(store.update({ ownerId: ownerA, sessionId: randomUUID(), requestId: randomUUID(), fingerprint: "stale", kind: "chat", status: "completed" }), { code: "WEB_LEASE_LOST" });
    await store.close(); await next.start();
  } finally { await store.close(); await next.close(); }
});

test("正式启动入口加载可信认证模块、连接独立数据库并完整关闭服务", async () => {
  await assert.rejects(startWebServer({}), /MODEL_ENCRYPTION_KEY/);
  const socket = createServer();
  await new Promise<void>(resolve => socket.listen(0, "127.0.0.1", resolve));
  const address = socket.address(); assert.ok(address && typeof address !== "string");
  const port = address.port;
  await new Promise<void>((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
  const database = new URL(connectionString!); database.searchParams.set("options", "-c search_path=" + schema);
  const web = await startWebServer({ DATABASE_URL: database.toString(), MODEL_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    WEB_AUTH_MODULE: fileURLToPath(new URL("../fixtures/web-auth.ts", import.meta.url)), WEB_PORT: String(port),
    RESEARCH_S3_BUCKET: "pi-web-boot-test", RESEARCH_S3_ACCESS_KEY_ID: "test-only", RESEARCH_S3_SECRET_ACCESS_KEY: "test-only",
    RESEARCH_S3_ENDPOINT: "http://127.0.0.1:28333", RESEARCH_S3_FORCE_PATH_STYLE: "true" });
  try {
    assert.equal((await fetch(web.address + "/health")).status, 200);
    assert.equal((await fetch(web.address + "/api/v2/preferences")).status, 401);
    const client = new ConsensusClient({ baseUrl: web.address + "/api/v2", headers: () => ({ authorization: "Bearer boot-test" }) });
    await client.savePreferences({ language: "boot test" }); assert.equal((await client.preferences()).language, "boot test");
  } finally { await web.close(); }
  const next = new PostgresWebStore(pool);
  try { await next.start(); } finally { await next.close(); }
});
