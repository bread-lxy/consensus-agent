import test from "node:test";
import assert from "node:assert/strict";
import { assertPublicAddress, validateModelUrl, createGuardedFetch, createInferenceFetch } from "../../src/models/network.js";

test("拒绝私有、保留、IPv4 映射和不安全 URL", () => {
  for (const value of ["127.0.0.1", "10.0.0.1", "169.254.169.254", "100.64.0.1", "::1", "fc00::1", "::ffff:127.0.0.1", "192.0.2.1"]) assert.throws(() => assertPublicAddress(value));
  for (const url of ["http://example.com", "https://user:pass@example.com", "https://localhost", "https://127.1", "https://example.com/#secret"]) assert.throws(() => validateModelUrl(url));
});
test("校验所有 DNS 地址、固定地址发送、拒绝重定向", async () => {
  let sent = 0;
  const fetch = createGuardedFetch({
    resolve: async () => [{ address: "93.184.216.34", family: 4 }],
    send: async (_request, addresses) => { sent++; assert.equal(addresses[0]?.address, "93.184.216.34"); return new Response("ok"); },
  });
  assert.equal(await (await fetch("https://model.example")).text(), "ok");
  assert.equal(sent, 1);
  const unsafe = createGuardedFetch({
    resolve: async () => [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.1", family: 4 }],
    send: async () => { throw new Error("must not send"); },
  });
  await assert.rejects(unsafe("https://model.example"), { code: "MODEL_UNSAFE_ADDRESS" });
  const redirected = createGuardedFetch({
    resolve: async () => [{ address: "93.184.216.34", family: 4 }],
    send: async () => new Response(null, { status: 302, headers: { location: "https://another.example" } }),
  });
  await assert.rejects(redirected("https://model.example"), { code: "MODEL_REDIRECT" });
});

test("完整请求地址、跨来源拒绝、平台价格限制", async () => {
  let seen: Request | undefined;
  const transport = (async (input, init) => { seen = new Request(input, init); return new Response("ok"); }) as typeof fetch;
  const custom = createInferenceFetch("https://model.example/proxy/invoke", true, transport);
  await custom("https://model.example/v1/chat/completions", { method: "POST", body: "{}" });
  assert.equal(seen?.url, "https://model.example/proxy/invoke");
  await assert.rejects(custom("https://other.example/chat/completions", { method: "POST", body: "{}" }), { code: "MODEL_ENDPOINT_MISMATCH" });
  const trial = createInferenceFetch("https://openrouter.ai/api/v1", false, transport, "mock:free");
  await trial("https://openrouter.ai/api/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "paid", models: ["paid"], plugins: [{ id: "web" }], provider: { allow_fallbacks: true } }) });
  const body = await seen!.json();
  assert.equal(body.model, "mock:free");
  assert.equal(body.models, undefined);
  assert.deepEqual(body.plugins, []);
  assert.deepEqual(body.provider, { allow_fallbacks: false, max_price: { prompt: 0, completion: 0, request: 0 } });
});

test("请求次数回调覆盖失败，HTTP 错误不会返回提供商回显的密钥", async () => {
  let count = 0;
  const fetch = createGuardedFetch({
    resolve: async () => [{ address: "93.184.216.34", family: 4 }],
    beforeRequest: async () => { count++; },
    send: async () => Response.json({ error: { message: "secret-key" } }, { status: 401 }),
  });
  const response = await fetch("https://model.example");
  assert.equal(count, 1);
  assert.equal(response.status, 401);
  assert.ok(!(await response.text()).includes("secret-key"));
});

test("取消的请求不会发送，超大响应终止读取", async () => {
  let sent = 0;
  const fetch = createGuardedFetch({
    resolve: async () => [{ address: "93.184.216.34", family: 4 }],
    send: async () => { sent++; return new Response(new Uint8Array(17 * 1024 * 1024)); },
  });
  const signal = AbortSignal.abort();
  await assert.rejects(fetch("https://model.example", { signal }));
  assert.equal(sent, 0);
  await assert.rejects((await fetch("https://model.example")).arrayBuffer(), { code: "MODEL_RESPONSE_TOO_LARGE" });
});
