import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { productFixture } from "../fixtures/web-product.js";
import { draft } from "../fixtures/model-server.js";
import { migrateWeb } from "../../src/web/migrations.js";
import { acquireExecution } from "../../src/web/lifecycle.js";
import { PostgresWebStore } from "../../src/web/store.js";

let fixture: Awaited<ReturnType<typeof productFixture>>;
let owner: string, other: string, token: string;
const password = "web-test-password-only";
const headers = () => ({ authorization: "Bearer " + token });
before(async () => { fixture = await productFixture(); });
after(async () => { await fixture?.close(); });

test("账户兼容：注册、原密码/令牌、重复迁移、Cookie、退出与跨用户访问", async () => {
  const { app, pool, accounts } = fixture;
  const registered = await app.inject({ method: "POST", url: "/api/auth/register", payload: { username: "Ａlice", password, transport: "bearer" } });
  assert.equal(registered.statusCode, 200); ({ token, user: { id: owner } } = registered.json());
  other = (await accounts.register("Other", password)).id;
  const old = (await pool.query("SELECT password_salt,password_hash FROM app_users WHERE id=$1", [owner])).rows[0];
  await migrateWeb(pool); await migrateWeb(pool);
  assert.deepEqual((await pool.query("SELECT password_salt,password_hash FROM app_users WHERE id=$1", [owner])).rows[0], old);
  assert.equal((await app.inject({ url: "/api/session", headers: headers() })).json().user.id, owner);
  assert.equal((await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "alice", password: "incorrect-password" } })).statusCode, 401);
  const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "alice", password } });
  assert.equal(login.statusCode, 200);
  const cookie = login.cookies[0]!;
  assert.equal((await app.inject({ url: "/api/session", cookies: { [cookie.name]: cookie.value } })).json().user.id, owner);
  await app.inject({ method: "POST", url: "/api/auth/logout", cookies: { [cookie.name]: cookie.value }, payload: {} });
  assert.equal((await app.inject({ url: "/api/session", cookies: { [cookie.name]: cookie.value } })).json().authenticated, false);
  await pool.query("UPDATE app_sessions SET expires_at=now()-interval '1 second' WHERE hash=$1", [createHash("sha256").update(token).digest("hex")]);
  assert.equal((await app.inject({ url: "/api/v2/preferences", headers: headers() })).statusCode, 401);
  token = (await app.inject({ method: "POST", url: "/api/auth/login", payload: { username: "alice", password, transport: "bearer" } })).json().token;
});

test("旧模型转换不调用模型；显式验证幂等、所有权隔离且密钥不返回浏览器", async () => {
  const { product, pool, server, models } = fixture;
  const secret = "old-deployment-test-secret", iv = randomBytes(12);
  const encrypt = createCipheriv("aes-256-gcm", createHash("sha256").update(secret).update("\0model-provider").digest(), iv);
  const data = Buffer.concat([encrypt.update("old-test-key"), encrypt.final()]);
  const encrypted = [iv, encrypt.getAuthTag(), data].map(value => value.toString("base64url")).join(".");
  await pool.query(`INSERT INTO model_providers VALUES($1,$2,$3,$4,$5,false,$6,true,$7,$8)`, ["custom_old", owner, "原有模型", "openai_compatible", draft.baseUrl, draft.modelId, { adapter: "generic", profile: { contextWindow: 128000, maxOutputTokens: 4096 } }, encrypted]);
  const before = server.requests.length;
  await product.stageLegacyModels(); assert.equal((await product.imports(owner)).length, 0);
  await product.stageLegacyModels("incorrect-old-key"); assert.ok((await product.imports(owner))[0]!.issue);
  await product.stageLegacyModels(secret); await product.stageLegacyModels(secret);
  assert.equal(server.requests.length, before);
  const imports = await product.imports(owner); assert.equal(imports.length, 1); assert.equal(imports[0]!.issue, null);
  assert.equal(JSON.stringify(imports).includes("old-test-key"), false);
  await assert.rejects(product.importModel(other, imports[0]!.id), { code: "NOT_FOUND" });
  const result = await product.importModel(owner, imports[0]!.id);
  const after = server.requests.length; assert.ok(after > before);
  assert.equal((await product.importModel(owner, imports[0]!.id)).id, result.id); assert.equal(server.requests.length, after);
  assert.equal(JSON.stringify(result).includes("old-test-key"), false);
  await models.setDefaultConnection(owner, result.id);
  assert.equal((await pool.query("SELECT encrypted_api_key FROM model_providers WHERE id='custom_old'")).rows[0].encrypted_api_key, encrypted);
});

test("会话列表、名称与归档；旧研究、证据、图表只读且按账户隔离", async () => {
  const { app, pool, product } = fixture;
  const created = await app.inject({ method: "POST", url: "/api/v2/sessions", headers: headers(), payload: { selection: { mode: "auto" } } });
  assert.equal(created.statusCode, 200);
  const id = created.json().sessionId;
  await product.metadata(owner, id, { title: "完整研究", archived: true });
  assert.equal((await product.list(owner, true, 0, 30)).items[0]!.title, "完整研究");
  assert.equal((await product.list(other, true, 0, 30)).items.length, 0);
  await assert.rejects(product.metadata(other, id, { title: "跨账户" }), { code: "NOT_FOUND" });
  const task = randomUUID(), evidence = randomUUID(), figure = randomUUID(), foreign = randomUUID();
  await pool.query("INSERT INTO research_tasks(id,owner_id,payload) VALUES($1,$2,$3),($4,$5,$6)", [task, owner, { title: "旧研究", status: "completed", reportMarkdown: "报告正文" }, foreign, other, { title: "其他账户" }]);
  await pool.query("INSERT INTO research_entities VALUES($1,$2,'evidence',$3)", [evidence, task, { title: "证据", quote: "可核查原文", url: "javascript:alert(1)", secret: "private-metadata" }]);
  await pool.query("INSERT INTO research_figure_images VALUES($1,$2,$3)", [figure, task, Buffer.from("png-test")]);
  const get = (url: string) => app.inject({ url, headers: headers() });
  const detail = await get(`/api/v2/legacy/research/${task}`);
  assert.equal(detail.json().reportMarkdown, "报告正文"); assert.equal(detail.body.includes("private-metadata"), false); assert.equal(detail.body.includes("javascript:"), false);
  assert.equal((await get(`/api/v2/legacy/research/${task}/entities/${evidence}`)).json().content, "可核查原文");
  assert.equal((await get(`/api/v2/legacy/research/${foreign}`)).statusCode, 404);
  assert.equal((await get(`/api/v2/legacy/research/${foreign}/entities/${evidence}`)).statusCode, 404);
  assert.equal((await get(`/api/v2/legacy/research/${task}/figures/${figure}`)).body, "png-test");
  assert.equal((await get(`/api/v2/legacy/research/${foreign}/figures/${figure}`)).statusCode, 404);
  assert.equal((await app.inject({ method: "DELETE", url: `/api/v2/legacy/research/${task}`, headers: headers() })).statusCode, 404);
  const review = randomUUID(), delivery = randomUUID();
  await pool.query("INSERT INTO research_entities VALUES($1,$2,'assessments',$3),($4,$2,'research_deliveries',$5)", [review, task,
    { title: "历史评审", passed: false, dimensions: [{ key: "evidence", score: 2, reason: "覆盖不足" }], findings: [{ message: "补充独立证据", evidenceIds: [evidence] }] },
    delivery, { title: "报告版本", version: 2, contentMarkdown: "保存的历史版本" }]);
  const classified = (await get(`/api/v2/legacy/research/${task}?kind=assessments`)).json();
  assert.equal(classified.entities.length, 1); assert.equal(classified.entities[0].details.dimensions[0].score, 2);
  assert.equal((await get(`/api/v2/legacy/research/${task}/entities/${delivery}`)).json().content, "保存的历史版本");
  const exported = await get(`/api/v2/legacy/research/${task}/export?format=json`);
  assert.equal(exported.json().entities.length, 3); assert.equal(exported.body.includes("private-metadata"), false);
  const csv = (await get(`/api/v2/legacy/research/${task}/export?format=csv`)).body;
  assert.match(csv, /publishedAt/); assert.equal(csv.includes("javascript:"), false);
  assert.equal((await get(`/api/v2/legacy/research/${foreign}/export?format=json`)).statusCode, 404);
});

test("新增 Web 输入及关联研究字段重复迁移后保留，按账户隔离", async () => {
  const { app, store } = fixture;
  const parent = (await app.inject({ method: "POST", url: "/api/v2/sessions", headers: headers(), payload: { selection: { mode: "auto" } } })).json().sessionId;
  const scope = { ownerId: owner, sessionId: parent };
  const input = { requestId: randomUUID(), message: "保存的补充要求", priority: "followUp" as const, runId: "test-run", createdAt: new Date().toISOString(), status: "queued" as const };
  await store.saveInputs(scope, [input]); await migrateWeb(fixture.pool);
  assert.deepEqual(await store.inputs(scope), [input]); assert.deepEqual(await store.inputs({ ...scope, ownerId: other }), []);
  const view = await app.inject({ url: `/api/v2/sessions/${parent}/inputs`, headers: headers() });
  assert.equal(view.json()[0].status, "interrupted");
  const requestId = randomUUID();
  const child = (await app.inject({ method: "POST", url: "/api/v2/research", headers: headers(), payload: { requestId, question: "关联研究问题", title: "关联研究", selection: { mode: "auto" }, parentSessionId: parent } })).json().sessionId;
  const childScope = { ownerId: owner, sessionId: child };
  for (let count = 0; count < 300 && (await store.request(childScope, requestId))?.status === "active"; count++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal((await store.request(childScope, requestId))?.status, "completed");
  assert.equal(await store.parent({ ownerId: owner, sessionId: child }), parent);
});

test("新研究入口保存首条问题、标题和提交编号，重试不重复运行，手动标题不会被覆盖", async () => {
  const { app, pool, product, store } = fixture;
  const payload = { requestId: randomUUID(), selection: { mode: "auto" }, question: "研究 agent 的公开进展", context: { informationCutoff: "2026-12-12" } };
  const created = await app.inject({ method: "POST", url: "/api/v2/research", headers: headers(), payload });
  assert.equal(created.statusCode, 201, created.body);
  const id = created.json().sessionId, scope = { ownerId: owner, sessionId: id };
  for (let attempt = 0; attempt < 300; attempt++) {
    if ((await store.request(scope, payload.requestId))?.status !== "active" && !await store.pendingTitle(scope)) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const row = (await pool.query("SELECT run,settings FROM research_sessions WHERE owner_id=$1 AND id=$2", [owner, id])).rows[0];
  assert.equal(row.run.prompt, payload.question); assert.equal(row.run.status, "completed");
  assert.equal(row.settings.researchContext.informationCutoff, payload.context.informationCutoff);
  const metadata = await app.inject({ url: `/api/v2/sessions/${id}/metadata`, headers: headers() });
  assert.equal(metadata.json().titleStatus, "ready"); assert.equal(metadata.json().title, fixture.server.state.title);
  const calls = fixture.server.requests.length;
  const repeated = await app.inject({ method: "POST", url: "/api/v2/research", headers: headers(), payload });
  assert.deepEqual(repeated.json(), created.json()); assert.equal(fixture.server.requests.length, calls);
  const reloaded = new PostgresWebStore(pool);
  assert.equal((await reloaded.createdResearch(owner, payload.requestId))?.sessionId, id);
  assert.equal(await reloaded.createdResearch(other, payload.requestId), undefined);
  await pool.query("UPDATE web_sessions SET title_status='pending' WHERE owner_id=$1 AND session_id=$2", [owner, id]);
  await product.metadata(owner, id, { title: "手动确定的研究名称" });
  await store.finishTitle(scope, payload.question, "迟到的模型标题");
  assert.equal((await app.inject({ url: `/api/v2/sessions/${id}/metadata`, headers: headers() })).json().title, "手动确定的研究名称");
  await migrateWeb(pool);
  assert.equal((await reloaded.createdResearch(owner, payload.requestId))?.sessionId, id);
});

test("旧体验标题重新生成，迁移重复执行与手动名称保持安全", async () => {
  const { app, pool, store } = fixture;
  const create = async () => (await app.inject({ method: "POST", url: "/api/v2/sessions", headers: headers(), payload: { selection: { mode: "auto" } } })).json().sessionId as string;
  const automatic = await create(), manual = await create();
  await pool.query(`UPDATE web_sessions SET binding=jsonb_set(binding,'{source}','"trial"'), initial_question='研究一下 agent 的最新动态',title='研究一下 agent 的最新动态',title_status='ready',title_source=CASE WHEN session_id=$1 THEN 'automatic' ELSE 'manual' END WHERE session_id=ANY($2::text[])`, [automatic, [automatic, manual]]);
  await migrateWeb(pool); await migrateWeb(pool);
  assert.equal(await store.pendingTitle({ ownerId: owner, sessionId: automatic }), "研究一下 agent 的最新动态");
  assert.equal(await store.pendingTitle({ ownerId: owner, sessionId: manual }), undefined);
  await store.finishTitle({ ownerId: other, sessionId: automatic }, "研究一下 agent 的最新动态", "越权名称");
  assert.ok(await store.pendingTitle({ ownerId: owner, sessionId: automatic }));
  await store.finishTitle({ ownerId: owner, sessionId: automatic }, "研究一下 agent 的最新动态", "Agent 近期进展");
  await migrateWeb(pool);
  const saved = (await pool.query("SELECT title,title_status,title_generated_at FROM web_sessions WHERE session_id=$1", [automatic])).rows[0];
  assert.equal(saved.title, "Agent 近期进展"); assert.equal(saved.title_status, "ready"); assert.ok(saved.title_generated_at);
  assert.equal((await pool.query("SELECT title,title_source FROM web_sessions WHERE session_id=$1", [manual])).rows[0].title_source, "manual");
});

test("列表搜索与状态筛选覆盖所有分页，数量和问题截止时间按账户隔离", async () => {
  const { pool, product } = fixture;
  const isolatedOwner = randomUUID(), foreignOwner = randomUUID();
  for (let index = 0; index < 35; index++) {
    const id = randomUUID(), status = index === 0 ? "failed" : "completed";
    await pool.query("INSERT INTO research_sessions(owner_id,id,settings,run) VALUES($1,$2,$3,$4)", [isolatedOwner, id, { researchContext: { informationCutoff: "2026-12-01" } }, { status }]);
    await pool.query("INSERT INTO web_sessions(owner_id,session_id,binding,title,initial_question) VALUES($1,$2,'{}',$3,$4)", [isolatedOwner, id, `列表研究 ${index}`, index === 0 ? "远处的唯一问题" : "普通问题"]);
  }
  const page = await product.list(isolatedOwner, false, 0, 30);
  assert.equal(page.total, 35); assert.equal(page.items.length, 30); assert.equal(page.nextOffset, 30);
  assert.equal(page.items.some(item => item.question === "远处的唯一问题"), false);
  const found = await product.list(isolatedOwner, false, 0, 30, "唯一", "stopped");
  assert.equal(found.total, 35); assert.equal(found.matchedTotal, 1); assert.equal(found.items[0]?.question, "远处的唯一问题");
  assert.equal(found.items[0]?.informationCutoff, "2026-12-01"); assert.equal(found.nextOffset, null);
  assert.equal((await product.list(isolatedOwner, false, 0, 30, "唯一", "finished")).matchedTotal, 0);
  assert.equal((await product.list(foreignOwner, false, 0, 30, "唯一")).total, 0);
  await pool.query("DELETE FROM research_sessions WHERE owner_id=$1", [isolatedOwner]);
});

test("标题次数与延期持久保存，第三次失败可手动重试且不能覆盖手动标题", async () => {
  const { pool, store, product, app } = fixture;
  const id = (await app.inject({ method: "POST", url: "/api/v2/sessions", headers: headers(), payload: { selection: { mode: "auto" } } })).json().sessionId;
  const scope = { ownerId: owner, sessionId: id }, question = "标题恢复测试";
  await pool.query("UPDATE web_sessions SET initial_question=$2,title_source='automatic',title_status='pending' WHERE session_id=$1", [id, question]);
  for (let attempt = 1; attempt <= 3; attempt++) {
    assert.deepEqual(await store.claimTitle(scope), { question, attempt });
    assert.equal(await store.claimTitle(scope), undefined);
    await store.failTitle(scope, question, 60_000);
    assert.equal((await store.pendingTitles(100)).some(row => row.sessionId === id), false);
    await pool.query("UPDATE web_sessions SET title_next_attempt_at=now()-interval '1 second' WHERE session_id=$1", [id]);
  }
  await migrateWeb(pool); await migrateWeb(pool);
  assert.equal((await pool.query("SELECT title_attempts,title_status FROM web_sessions WHERE session_id=$1", [id])).rows[0].title_status, "failed");
  assert.equal(await store.retryTitle({ ...scope, ownerId: other }), false);
  assert.equal(await store.retryTitle(scope), true); assert.equal(await store.retryTitle(scope), false);
  assert.deepEqual(await store.claimTitle(scope), { question, attempt: 1 });
  await product.metadata(owner, id, { title: "手动保存名称" });
  await store.finishTitle(scope, question, "自动标题");
  assert.equal((await pool.query("SELECT title FROM web_sessions WHERE session_id=$1", [id])).rows[0].title, "手动保存名称");
});

test("真实数据库发布交接：新实例等待，旧实例释放后独占执行权", async () => {
  const next = new PostgresWebStore(fixture.pool), stop = new AbortController(); let ready = false;
  const waiting = acquireExecution(next, stop.signal, () => { ready = true; }, 10);
  await new Promise(resolve => setTimeout(resolve, 35)); assert.equal(ready, false);
  await fixture.store.close(); await waiting;
  try { assert.equal(ready, true); const third = new PostgresWebStore(fixture.pool); try { await assert.rejects(third.start(), { code: "WEB_INSTANCE_BUSY" }); } finally { await third.close(); } }
  finally { await next.close(); }
});
