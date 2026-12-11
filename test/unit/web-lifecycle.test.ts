import { test } from "node:test";
import assert from "node:assert/strict";
import { acquireExecution, searchTransport } from "../../src/web/lifecycle.js";
import { WebError } from "../../src/web/errors.js";
import { MemoryWebStore, webFixture } from "../fixtures/web.js";

test("等待执行权期间提供健康检查，认证业务请求带 Retry-After", async () => {
  let ready = false;
  const fixture = await webFixture({}, { ready: () => ready, health: () => ({ status: ready ? "ok" : "standby", ready, commit: "test", protocolVersion: 1, search: true, calculations: true }) });
  try {
    const health = await fetch(fixture.address + "/api/health");
    assert.equal(health.status, 200); assert.equal((await health.json()).ready, false);
    assert.equal((await fetch(fixture.address + "/api/ready")).status, 503);
    const waiting = await fetch(fixture.address + "/api/v2/preferences", { headers: { Authorization: "Bearer a" } });
    assert.equal(waiting.status, 503); assert.equal(waiting.headers.get("retry-after"), "3");
    ready = true; assert.deepEqual(await fixture.client().preferences(), {});
  } finally { await fixture.close(); }
});
test("执行锁等待可取消，只有取得锁后才发出就绪通知", async () => {
  const store = new MemoryWebStore(), stop = new AbortController(); let attempts = 0, ready = 0;
  store.start = async () => { attempts++; if (attempts < 3) throw new WebError("WEB_INSTANCE_BUSY", "已有进程", 409); };
  await acquireExecution(store, stop.signal, () => ready++, 1);
  assert.equal(attempts, 3); assert.equal(ready, 1);
  store.start = async () => { stop.abort(); throw new WebError("WEB_INSTANCE_BUSY", "已有进程", 409); };
  await acquireExecution(store, stop.signal, () => ready++, 1); assert.equal(ready, 1);
  await assert.rejects(acquireExecution({ ...store, start: async () => { throw new Error("database"); } } as unknown as MemoryWebStore, new AbortController().signal, () => ready++, 1), /database/);
});
test("搜索认证仅发到固定 HTTPS 搜索端点并保留取消和禁止跳转", async () => {
  const seen: Request[] = [];
  const send = searchTransport("https://search.example/private/", "search-secret", async input => { seen.push(input as Request); return Response.json({}); })!;
  const stop = new AbortController();
  await send("https://search.example/private/search?q=test", { signal: stop.signal, redirect: "error" });
  await send("https://other.example/private/search"); await send("https://search.example/not-search");
  assert.equal(seen[0].headers.get("authorization"), "Bearer search-secret"); assert.equal(seen[0].redirect, "error");
  assert.equal(seen[1].headers.has("authorization"), false); assert.equal(seen[2].headers.has("authorization"), false);
  stop.abort(); assert.equal(seen[0].signal.aborted, true);
  assert.throws(() => searchTransport("http://search.example", "secret")); assert.equal(searchTransport(undefined, undefined), undefined);
});
