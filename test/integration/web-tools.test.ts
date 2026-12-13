import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { productFixture } from "../fixtures/web-product.js";
import { ResearchToolService } from "../../src/web/tool-settings.js";

let fixture: Awaited<ReturnType<typeof productFixture>>;
before(async () => { fixture = await productFixture(); });
after(async () => { await fixture?.close(); });

test("研究工具 API 认证与账户隔离；密钥加密、留空保留、显式移除和平台恢复", async () => {
  const { app, pool, researchTools } = fixture;
  const register = async (username: string) => (await app.inject({ method: "POST", url: "/api/auth/register", payload: { username, password: "test-tools-password", transport: "bearer" } })).json();
  const a = await register("ToolsA"), b = await register("ToolsB");
  const headers = { authorization: `Bearer ${a.token}` };
  assert.equal((await app.inject({ url: "/api/v2/research-tools" })).statusCode, 401);
  const saved = await app.inject({ method: "PUT", url: "/api/v2/research-tools", headers, payload: {
    mode: "personal", defaultSearch: "exa", providers: { exa: { enabled: true, apiKey: "private-exa-key" }, firecrawl: { enabled: true, apiKey: "private-firecrawl-key" } },
    limits: { modelRequests: 7, toolCalls: 9, calculations: 3, maxDurationMs: 60000 }, secUserAgent: "Research contact@example.com",
  } });
  assert.equal(saved.statusCode, 200, saved.body); assert.doesNotMatch(saved.body, /private-(exa|firecrawl)-key|ciphertext/);
  const stored = (await pool.query("SELECT settings FROM web_research_tool_settings WHERE owner_id=$1", [a.user.id])).rows[0].settings;
  assert.doesNotMatch(JSON.stringify(stored), /private-exa-key/); assert.ok(stored.providers.exa.encryptedApiKey.ciphertext);
  assert.throws(() => fixture.cipher.decrypt(stored.providers.exa.encryptedApiKey, b.user.id, "research-tool:exa"));
  assert.equal((await app.inject({ url: "/api/v2/research-tools", headers: { authorization: `Bearer ${b.token}` } })).json().providers.exa.keyConfigured, false);
  await researchTools.save(a.user.id, { providers: { exa: { enabled: true } } });
  assert.equal((await researchTools.resolve(a.user.id)).search?.provider, "exa");
  assert.equal((await researchTools.resolve(a.user.id)).reader?.firecrawlApiKey, "private-firecrawl-key");
  assert.deepEqual((await researchTools.runOptions(a.user.id, { limits: { modelRequests: 2 }, hardLimits: { modelRequests: 5 } })).limits, { modelRequests: 2, toolCalls: 9, calculations: 3, maxDurationMs: 60000 });
  await assert.rejects(researchTools.save(a.user.id, { providers: { exa: { apiKey: null } } }), /填写密钥/);
  await researchTools.save(a.user.id, { providers: { exa: { enabled: false, apiKey: null }, firecrawl: { enabled: false, apiKey: null } } });
  assert.equal((await researchTools.get(a.user.id)).providers.exa.keyConfigured, false);
  const platform = new ResearchToolService(pool, fixture.cipher, { search: { provider: "tavily", apiKey: "platform-only-key" } });
  await platform.save(a.user.id, { mode: "platform" });
  assert.equal((await platform.resolve(a.user.id)).search?.provider, "tavily");
  assert.doesNotMatch(JSON.stringify(await platform.get(a.user.id)), /platform-only-key/);
  assert.equal((await platform.resolve(b.user.id)).search?.provider, "tavily");
});

test("原主分支的真实 AES-GCM 密钥格式可重新加密迁移，保留旧表并保护新设置", async () => {
  const { pool, researchTools, accounts, cipher } = fixture;
  const owner = (await accounts.register("LegacyTools", "test-tools-password")).id;
  const secret = "old-deployment-secret-for-tools";
  const iv = randomBytes(12), key = createHash("sha256").update(secret).update("\0research-tools:v1").digest();
  const encrypt = createCipheriv("aes-256-gcm", key, iv); encrypt.setAAD(Buffer.from(`${owner}:exa`));
  const data = Buffer.concat([encrypt.update("legacy-exa-test-key", "utf8"), encrypt.final()]);
  const old = { version: 1, providers: { tavily: { enabled: true }, exa: { enabled: true, encryptedApiKey: [iv, encrypt.getAuthTag(), data].map(part => part.toString("base64url")).join(".") }, firecrawl: { enabled: false } },
    secUserAgent: "Legacy research contact@example.com", doclingEnabled: true, limits: { maxTokens: 500000, maxToolCalls: 40, maxDurationMs: 1800000, subagentConcurrency: 3 } };
  await pool.query("CREATE TABLE IF NOT EXISTS app_settings(key text PRIMARY KEY,value jsonb NOT NULL)");
  await pool.query("INSERT INTO app_settings VALUES($1,$2)", [`research-tools:v1:${owner}`, old]);
  await researchTools.stageLegacy("incorrect-old-secret");
  assert.equal((await researchTools.get(owner)).providers.exa.keyConfigured, false);
  await researchTools.stageLegacy(secret); await researchTools.stageLegacy(secret);
  const saved = await researchTools.get(owner);
  assert.equal(saved.mode, "personal"); assert.equal(saved.defaultSearch, "exa"); assert.equal(saved.limits.toolCalls, 40); assert.equal(saved.providers.tavily.enabled, false);
  const config = await researchTools.resolve(owner); assert.equal(config.search?.provider, "exa");
  assert.equal(config.search && "apiKey" in config.search ? config.search.apiKey : undefined, "legacy-exa-test-key");
  const stored = (await pool.query("SELECT settings FROM web_research_tool_settings WHERE owner_id=$1", [owner])).rows[0].settings;
  assert.equal(cipher.decrypt(stored.providers.exa.encryptedApiKey, owner, "research-tool:exa"), "legacy-exa-test-key");
  assert.deepEqual((await pool.query("SELECT value FROM app_settings WHERE key=$1", [`research-tools:v1:${owner}`])).rows[0].value, old);
  await researchTools.save(owner, { providers: { exa: { apiKey: "replacement-key" } } });
  await researchTools.stageLegacy(secret);
  const replaced = await researchTools.resolve(owner);
  assert.equal(replaced.search && "apiKey" in replaced.search ? replaced.search.apiKey : undefined, "replacement-key");
});

test("旧账户仅保存 Firecrawl Key 时，启停状态迁移均保留平台搜索", async () => {
  const { pool, cipher, accounts } = fixture;
  const service = new ResearchToolService(pool, cipher, { search: { provider: "tavily", apiKey: "platform-search-key" } });
  const secret = "old-firecrawl-settings-key", key = createHash("sha256").update(secret).update("\0research-tools:v1").digest();
  for (const enabled of [false, true]) {
    const owner = (await accounts.register(`Firecrawl${enabled}`, "test-tools-password")).id;
    const iv = randomBytes(12), encrypt = createCipheriv("aes-256-gcm", key, iv); encrypt.setAAD(Buffer.from(`${owner}:firecrawl`));
    const data = Buffer.concat([encrypt.update("legacy-firecrawl-key", "utf8"), encrypt.final()]);
    await pool.query("INSERT INTO app_settings VALUES($1,$2)", [`research-tools:v1:${owner}`, { version: 1, providers: {
      tavily: { enabled: true }, exa: { enabled: false }, firecrawl: { enabled, encryptedApiKey: [iv, encrypt.getAuthTag(), data].map(part => part.toString("base64url")).join(".") },
    }, secUserAgent: null }]);
    await service.stageLegacy(secret);
    const config = await service.resolve(owner), publicSettings = await service.get(owner);
    assert.equal(publicSettings.mode, "platform"); assert.equal(publicSettings.providers.firecrawl.enabled, enabled);
    assert.equal(publicSettings.providers.firecrawl.keyConfigured, true); assert.equal(config.search?.provider, "tavily");
    assert.equal(config.reader?.firecrawlApiKey, enabled ? "legacy-firecrawl-key" : undefined);
  }
});
