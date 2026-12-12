import test from "node:test";
import assert from "node:assert/strict";
import { createSourceReader, publicUrl, MAX_SOURCE_BYTES } from "../../src/research/http.js";
import { searchWeb } from "../../src/research/search.js";
import { parseDocument } from "../../src/research/parse.js";
import { fork, type ChildProcess } from "node:child_process";
import { getEventListeners } from "node:events";
import { abortable, toolFailure } from "../../src/research/errors.js";
import { SandboxApiException } from "@alibaba-group/opensandbox";

test("Tavily 套餐与消费限额给出具体处理指引，不泄露上游响应", async () => {
  for (const [status, guidance] of [[432, /套餐额度/], [433, /消费.*限额/]] as const) {
    const network = { serviceFetch: (async () => new Response("upstream-secret-key", { status })) as typeof fetch };
    await assert.rejects(searchWeb({ provider: "tavily", apiKey: "key" }, { query: "query" }, undefined, network), error => {
      const message = toolFailure("search_web", error).message;
      assert.match(message, guidance); assert.doesNotMatch(message, /核对网址|upstream-secret-key/); return true;
    });
  }
});

test("OpenSandbox 按官方 HTTP 状态给出凭据、配置、实例、限流和服务处理指引", () => {
  for (const [status, guidance] of [[401, /密钥/], [403, /权限/], [400, /镜像/], [422, /配置/], [404, /实例状态/], [429, /不要立即重试/], [503, /服务暂时不可用/], [undefined, /服务暂时不可用/]] as const) {
    const error = new SandboxApiException({ message: "upstream-secret-key", statusCode: status, rawBody: "credential" });
    const message = toolFailure("run_python", error).message;
    assert.match(message, guidance); assert.doesNotMatch(message, /upstream-secret-key|credential/);
  }
});

const publicAddress = { address: "93.184.216.34", family: 4 };

test("来源读取逐次检查重定向目标并固定已检查的 IP", async () => {
  for (const url of ["file:///C:/Windows/win.ini", "https://u:p@example.org", "http://127.1", "https://[::ffff:127.0.0.1]", "https://host.local", "https://example.org:9000"]) assert.throws(() => publicUrl(url));
  const seen: string[] = [];
  const read = createSourceReader({
    resolve: async host => host === "bad.example" ? [publicAddress, { address: "10.0.0.1", family: 4 }] : [publicAddress],
    send: async (request, addresses) => {
      assert.deepEqual(addresses, [publicAddress]); seen.push(request.url);
      return request.url.endsWith("/start") ? new Response(null, { status: 302, headers: { location: "/final" } }) : new Response("ok", { headers: { "content-type": "text/plain" } });
    },
  });
  const result = await read("https://source.example/start");
  assert.equal(result.url, "https://source.example/final");
  assert.deepEqual(seen, ["https://source.example/start", "https://source.example/final"]);
  await assert.rejects(read("https://bad.example"), /PRIVATE_ADDRESS/);
  const redirected = createSourceReader({ resolve: async () => [publicAddress], send: async () => new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data" } }) });
  await assert.rejects(redirected("https://source.example"), /PRIVATE_ADDRESS/);
});

test("流式大小限制、HTTP 失败和取消不会保留未完成的正文", async () => {
  const oversized = createSourceReader({ resolve: async () => [publicAddress], send: async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(MAX_SOURCE_BYTES + 1)); controller.close(); },
  })) });
  await assert.rejects(oversized("https://source.example"), /RESPONSE_TOO_LARGE/);
  const refused = createSourceReader({ resolve: async () => [publicAddress], send: async () => new Response("echo-secret", { status: 429 }) });
  await assert.rejects(refused("https://source.example"), error => error instanceof Error && /RATE_LIMITED/.test(error.message) && !error.message.includes("echo-secret"));
  let cancelled = false;
  const read = createSourceReader({ resolve: async () => [publicAddress], send: async () => new Response(new ReadableStream({ cancel() { cancelled = true; } })) });
  const controller = new AbortController();
  const result = read("https://source.example", controller.signal);
  setTimeout(() => controller.abort(), 10);
  await assert.rejects(result, { name: "AbortError" });
  assert.ok(cancelled);
  const stuckDns = createSourceReader({ resolve: async () => new Promise(() => {}) });
  const dnsController = new AbortController();
  const dns = stuckDns("https://source.example", dnsController.signal);
  dnsController.abort();
  await assert.rejects(dns, { name: "AbortError" });
});

test("搜索调用保留查询、限制摘要和去重，未知上游响应不伪装成空结果", async () => {
  let request: Request | undefined;
  const response = { results: [
    { url: "https://source.example/report#one", title: "report", content: "snippet" },
    { url: "https://source.example/report#two", title: "same report", content: "duplicate" },
  ], unresponsive_engines: [["engine", "timeout"]] };
  const network = { serviceFetch: (async (input, init) => { request = new Request(input, init); return Response.json(response); }) as typeof fetch };
  const result = await searchWeb({ provider: "searxng", baseUrl: "http://search.internal/base/" }, { query: "capacity", time_range: "month" }, undefined, network);
  assert.equal(new URL(request!.url).pathname, "/base/search");
  assert.equal(new URL(request!.url).searchParams.get("format"), "json");
  assert.equal(result.results.length, 1); assert.ok(result.warnings.some(warning => warning.includes("未响应")));
  await searchWeb({ provider: "tavily", apiKey: "search-secret" }, { query: "capacity", max_results: 4 }, undefined, network);
  assert.equal(request!.headers.get("authorization"), "Bearer search-secret");
  const body = await request!.json();
  assert.equal(body.max_results, 4); assert.equal(body.include_answer, false); assert.equal(body.auto_parameters, false);
  const invalid = { serviceFetch: (async () => Response.json({ message: "wrong api" })) as typeof fetch };
  await assert.rejects(searchWeb({ provider: "searxng", baseUrl: "https://search.example" }, { query: "q" }, undefined, invalid), /SEARCH_RESPONSE_INVALID/);
  const failed = { serviceFetch: (async () => Response.json({ results: [], unresponsive_engines: [["all", "failed"]] })) as typeof fetch };
  await assert.rejects(searchWeb({ provider: "searxng", baseUrl: "https://search.example" }, { query: "q" }, undefined, failed), /SEARCH_INCOMPLETE/);
});

test("文档解析进程处理中可取消；CSV 保留原始文本", async () => {
  const csv = "period,value\n2024,120\n";
  let closed = false;
  let child: ChildProcess | undefined;
  const observe: NonNullable<Parameters<typeof parseDocument>[2]> = (path, options) => {
    child = fork(path, options); child.once("close", () => { closed = true; }); return child;
  };
  const parsed = await parseDocument({ bytes: new TextEncoder().encode(csv), url: "https://source.example/data.csv", contentType: "text/csv; charset=utf-8" }, undefined, observe);
  assert.equal(parsed.text, csv);
  assert.equal(closed, true);
  closed = false;
  const controller = new AbortController();
  const parsing = parseDocument({ bytes: new TextEncoder().encode("<p>test</p>"), url: "https://source.example", contentType: "text/html" }, controller.signal, observe);
  controller.abort();
  await assert.rejects(parsing, { name: "AbortError" });
  assert.equal(closed, true);
  assert.ok(child?.exitCode !== null || child?.signalCode !== null);
});

test("取消等待立即释放监听器，底层迟到的失败仍被处理", async () => {
  const controller = new AbortController();
  let fail!: (error: Error) => void;
  const operation = new Promise<void>((_resolve, reject) => { fail = reject; });
  const waiting = abortable(operation, controller.signal);
  controller.abort();
  await assert.rejects(waiting, { name: "AbortError" });
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  fail(new Error("late error"));
});

test("搜索服务回显凭据和超长元数据不会进入工具结果", async () => {
  const apiKey = "test-search-secret";
  const result = await searchWeb({ provider: "tavily", apiKey }, { query: "capacity" }, undefined, {
    serviceFetch: (async () => Response.json({ results: [
      { url: `https://source.example/?key=${apiKey}`, title: "credential echo" },
      { url: `https://source.example/${"x".repeat(4100)}`, title: "long URL" },
      { url: `https://source.example/${"中".repeat(500)}`, title: "long encoded URL" },
      { url: "https://source.example/report", title: apiKey, content: apiKey, published_date: apiKey + "d".repeat(5000) },
    ] })) as typeof fetch,
  });
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0]?.published_at_claimed?.length, 160);
  assert.doesNotMatch(JSON.stringify(result), /test-search-secret/);
  assert.match(result.warnings.join(" "), /忽略了 3 个/);
});
