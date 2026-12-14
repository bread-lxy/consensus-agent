import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { Pool } from "pg";
import { PostgresWebStore } from "../../src/web/store.js";
import { PostgresSessionStore } from "../../src/sessions/postgres.js";
import { ProductService } from "../../src/web/product.js";
import { ModelService } from "../../src/models/service.js";
import { ModelRepository } from "../../src/models/repository.js";
import { KeyCipher } from "../../src/models/crypto.js";
import { defaultResearchLimits } from "../../src/research/limits.js";
import { migrateWeb } from "../../src/web/migrations.js";
import type { DiscussionState } from "@consensus/web-contracts";
import { discussionStoreCases, initialDiscussion, pendingDiscussion, discussionRequest, completedDiscussion } from "../fixtures/discussion-store.js";
import { ownerA, ownerB } from "../fixtures/model-server.js";

const connectionString = process.env.TEST_DATABASE_URL;
if (!connectionString || !new URL(connectionString).pathname.endsWith("_test")) throw new Error("讨论状态数据库测试必须使用独立的 TEST_DATABASE_URL，名称以 _test 结尾。");
const schema = "pi_discussion_test_" + randomUUID().replaceAll("-", "");
const admin = new Pool({ connectionString }), pool = new Pool({ connectionString, options: "-c search_path=" + schema, max: 6, query_timeout: 10000 });
const sessions = new PostgresSessionStore(pool), store = new PostgresWebStore(pool);
before(async () => { await admin.query("CREATE SCHEMA " + schema); await migrateWeb(pool); await migrateWeb(pool); await store.start(); });
after(async () => { await store.close(); await pool.end(); await admin.query("DROP SCHEMA " + schema + " CASCADE"); await admin.end(); });
async function scope(ownerId = ownerA, sessionId: string = randomUUID(), discussion: DiscussionState | null = initialDiscussion()) {
  const value = { ownerId, sessionId }; await sessions.create({ scope: value, limits: defaultResearchLimits, researchContext: {} });
  await store.bind(value, { source: "personal", connectionId: randomUUID(), providerId: "mock", modelId: "mock", identity: "hash" },
    { requestId: randomUUID(), fingerprint: "create", question: "测试研究", discussion: discussion ?? undefined }); return value;
}
for (const entry of discussionStoreCases) test("PostgreSQL 讨论状态：" + entry.name, async () => entry.run({ store, scope }));

test("PostgreSQL 讨论列表：等待回答列入活动筛选与总数，元数据和归档保持相同状态", async () => {
  const isolated = randomUUID(), cipher = new KeyCipher(randomBytes(32).toString("base64"));
  const product = new ProductService(pool, new ModelService(new ModelRepository(pool), cipher), cipher);
  const waiting = await scope(isolated), finished = await scope(isolated, undefined, null), running = await scope(isolated, undefined, null);
  await pool.query("UPDATE research_sessions SET run=$3 WHERE owner_id=$1 AND id=ANY($2::text[])", [isolated, [waiting.sessionId, finished.sessionId], { status: "completed", prompt: "范围研究" }]);
  await pool.query("UPDATE research_sessions SET run=$3 WHERE owner_id=$1 AND id=$2", [isolated, running.sessionId, { status: "running", prompt: "执行研究" }]);
  const active = discussionRequest(waiting); await store.claim(active); await store.update(completedDiscussion(active));
  const runningRequest = { ...discussionRequest(running), discussion: undefined, expectedVersion: undefined }; await store.claim(runningRequest);
  const all = await product.list(isolated, false, 0, 30); assert.equal(all.total, 3); assert.equal(all.activeCount, 2);
  assert.equal(all.items.find(value => value.sessionId === waiting.sessionId)?.status, "waiting_user");
  const activeList = await product.list(isolated, false, 0, 30, "", "active"); assert.equal(activeList.matchedTotal, 2);
  assert.equal((await product.list(isolated, false, 0, 30, "", "finished")).matchedTotal, 1);
  assert.equal((await product.getMetadata(isolated, waiting.sessionId)).status, "waiting_user");
  assert.equal((await product.metadata(isolated, waiting.sessionId, { title: "手动名称", archived: true })).status, "waiting_user");
  const archived = await product.list(isolated, true, 0, 30, "手动名称", "active"); assert.equal(archived.matchedTotal, 1); assert.equal(archived.activeCount, 1);
  await assert.rejects(product.getMetadata(ownerB, waiting.sessionId), { code: "NOT_FOUND" });
  assert.equal(await store.discussion(finished), undefined);
});

test("PostgreSQL 讨论恢复：重启保留已确认状态，writer 关闭后不能修改讨论", async () => {
  const current = await scope(), request = discussionRequest(current); await store.claim(request);
  await store.checkpointDiscussion(request, { ...pendingDiscussion(2), version: 1 }); const beforeState = await store.discussion(current);
  await store.close(); await assert.rejects(store.update(completedDiscussion(request)), { code: "WEB_LEASE_LOST" });
  await assert.rejects(store.checkpointDiscussion(request, beforeState!), { code: "WEB_LEASE_LOST" });
  const restored = new PostgresWebStore(pool); await restored.start();
  try { assert.deepEqual(await restored.discussion(current), beforeState); assert.equal((await restored.request(current, request.requestId))?.status, "interrupted"); }
  finally { await restored.close(); }
});
