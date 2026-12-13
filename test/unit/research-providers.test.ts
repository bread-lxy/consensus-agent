import test from "node:test";
import assert from "node:assert/strict";
import { SessionManager, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { searchWeb } from "../../src/research/search.js";
import { createSourceReader, serviceJson } from "../../src/research/http.js";
import { createRenderedReader } from "../../src/research/firecrawl.js";
import { createResearchTools } from "../../src/tools/index.js";
import { ResearchSessionService } from "../../src/sessions/service.js";
import { MemoryFileStore } from "../../src/research/file-store.js";
import { MemorySessionStore } from "../fixtures/session-store.js";
import { modelServer, ownerB, selection } from "../fixtures/model-server.js";

const resolve = async () => [{ address: "93.184.216.34", family: 4 }];
test("Exa 官方请求适配搜索材料；响应凭据和内部地址不会交给 Agent", async () => {
  let request: Request | undefined;
  const result = await searchWeb({ provider: "exa", apiKey: "private-exa-test" }, { query: "公开资料", max_results: 3, time_range: "month" }, undefined, {
    serviceFetch: async (input, init) => {
      request = new Request(input, init);
      return Response.json({ results: [{ title: "来源", url: "https://public.example/doc", text: "内容 private-exa-test", publishedDate: "2026-01-02" },
        { title: "内部", url: "http://127.0.0.1/private" }, { title: "泄露", url: "https://public.example/private-exa-test" }] });
    },
  });
  assert.equal(request!.url, "https://api.exa.ai/search");
  assert.equal(request!.headers.get("x-api-key"), "private-exa-test");
  const body = await request!.json();
  assert.equal(body.numResults, 3); assert.equal(body.contents.text.maxCharacters, 1500); assert.ok(body.startPublishedDate);
  assert.equal(result.results.length, 1); assert.equal(result.results[0]!.published_at_claimed, "2026-01-02");
  assert.doesNotMatch(JSON.stringify(result), /private-exa-test/);
});

test("搜索服务按账户工具组装；默认服务、显式选择和停用服务分别处理", async () => {
  const calls: string[] = [], ctx = { sessionManager: SessionManager.inMemory() } as unknown as Parameters<ToolDefinition["execute"]>[4];
  const tools = createResearchTools({ search: { provider: "tavily", apiKey: "account-a-tavily" }, searchAlternatives: [{ provider: "exa", apiKey: "account-a-exa" }] }, false, {
    network: { serviceFetch: async (input, init) => { const request = new Request(input, init); calls.push(request.url); return Response.json({ results: [] }); } },
  });
  const search = tools.find(item => item.name === "search_web")!;
  await search.execute("one", { query: "默认" }, undefined, undefined, ctx);
  await search.execute("two", { query: "补充", provider: "exa" }, undefined, undefined, ctx);
  await assert.rejects(search.execute("three", { query: "禁用", provider: "searxng" }, undefined, undefined, ctx), /SEARCH_PROVIDER_DISABLED/);
  assert.deepEqual(calls, ["https://api.tavily.com/search", "https://api.exa.ai/search"]);
  assert.doesNotMatch(JSON.stringify(tools), /account-a-/);
  assert.equal(createResearchTools().some(item => item.name === "search_web"), false);
});

test("Firecrawl 检查原网址和最终网址，阻止内部地址和错误页面，遵循取消", async () => {
  let requests = 0;
  const network = { resolve, serviceFetch: async (input: string | URL | Request, init?: RequestInit) => {
    requests++; const request = new Request(input, init);
    assert.equal(request.url, "https://api.firecrawl.dev/v2/scrape");
    assert.equal(request.redirect, "error"); assert.equal(request.headers.get("authorization"), "Bearer firecrawl-test-key");
    return Response.json({ success: true, data: { markdown: "# 正文\n来自动态页面 firecrawl-test-key", rawHtml: "<h1>正文</h1>", metadata: { sourceURL: "https://public.example/final", statusCode: 200, title: "标题" } } });
  } };
  const read = createRenderedReader("firecrawl-test-key", network);
  await assert.rejects(read("http://127.0.0.1/"), /PRIVATE_ADDRESS/); assert.equal(requests, 0);
  const result = await read("https://public.example/doc");
  assert.equal(result.parsed.method, "firecrawl"); assert.equal(result.source.url, "https://public.example/final");
  assert.doesNotMatch(result.parsed.text, /firecrawl-test-key/);
  await assert.rejects(createRenderedReader("key", { resolve, serviceFetch: async () => Response.json({ success: true, data: { markdown: "error", metadata: { statusCode: 403 } } }) })("https://public.example"), /ACCESS_DENIED/);
  await assert.rejects(createRenderedReader("key", { resolve, serviceFetch: async () => Response.json({ success: true, data: { markdown: "private", metadata: { sourceURL: "http://10.0.0.1/" } } }) })("https://public.example"), /PRIVATE_ADDRESS/);
  const abort = new AbortController(); abort.abort(); await assert.rejects(read("https://public.example", abort.signal)); assert.equal(requests, 1);
});

test("只有已启用的动态读取服务补充空网页，材料仍可读取且保存原文件类型", async () => {
  let rendered = 0;
  const tools = createResearchTools({ reader: { firecrawlApiKey: "dynamic-test-key" } }, false, { network: { resolve,
    send: async () => new Response("<!doctype html><html><body><script>render()</script></body></html>", { headers: { "content-type": "text/html;charset=utf-8" } }),
    serviceFetch: async () => { rendered++; return Response.json({ success: true, data: { markdown: "# 完整动态正文\n\n这是读取到的可核查内容。", rawHtml: "<h1>完整动态正文</h1><p>这是读取到的可核查内容。</p>", metadata: { statusCode: 200 } } }); },
  } });
  const ctx = { sessionManager: SessionManager.inMemory() } as unknown as Parameters<ToolDefinition["execute"]>[4];
  const result = await tools.find(item => item.name === "read_source")!.execute("dynamic", { url: "https://public.example/doc" }, undefined, undefined, ctx);
  assert.equal(rendered, 1);
  const content = result.content[0]; assert.equal(content?.type, "text");
  const record = JSON.parse(content.type === "text" ? content.text : "");
  assert.equal(record.extraction, "firecrawl"); assert.equal(record.file.mediaType, "text/html");
  assert.ok(record.lines.some((line: { text: string }) => line.text.includes("完整动态正文")));
});

test("SEC 联系身份仅发送到 SEC 域名，重定向到其他来源时移除", async () => {
  const headers: string[] = [];
  const read = createSourceReader({ resolve, send: async request => {
    headers.push(request.headers.get("user-agent")!);
    return headers.length === 1 ? new Response(null, { status: 302, headers: { location: "https://public.example/doc" } }) : new Response("text");
  } }, 1024, "Research contact@example.com");
  await read("https://data.sec.gov/doc");
  assert.equal(headers[0], "Research contact@example.com"); assert.equal(headers[1], "ConsensusAgent/0.1 (public research)");
});

test("真实 Pi 会话按已认证账户组装研究服务，密钥不进入模型请求或持久消息", async () => {
  const store = new MemorySessionStore(), server = modelServer(), requests: string[] = [];
  const service = new ResearchSessionService({ store, files: new MemoryFileStore(), network: server.network,
    resolveResearch: async owner => ({ search: owner === ownerB ? { provider: "exa", apiKey: "owner-b-private-key" } : { provider: "tavily", apiKey: "owner-a-private-key" } }),
    researchDependencies: { network: { serviceFetch: async (input, init) => { const request = new Request(input, init);
      requests.push(request.headers.get("x-api-key") ?? request.headers.get("authorization")!);
      return Response.json({ results: [{ title: "公开资料", url: "https://public.example/doc", content: "来源摘要" }] });
    } } },
  });
  try {
    for (const owner of [selection().connection.ownerId, ownerB]) {
      const selected = selection(); selected.connection.ownerId = owner;
      const handle = await service.create(selected);
      server.toolCalls.push({ name: "search_web", args: { query: "公开资料" } });
      await handle.prompt("搜索公开资料"); await handle.close();
    }
    assert.deepEqual(requests, ["Bearer owner-a-private-key", "owner-b-private-key"]);
    assert.doesNotMatch(JSON.stringify(server.requests), /owner-[ab]-private-key/);
    assert.doesNotMatch(JSON.stringify([...store.sessions.values()]), /owner-[ab]-private-key/);
  } finally { await service.close(); }
});

test("Firecrawl 可接收材料容量内的 3 MiB 原文，搜索响应仍限制 2 MiB", async () => {
  const rawHtml = "<p>" + "a".repeat(3 * 1024 * 1024) + "</p>";
  const network = { resolve, serviceFetch: async () => Response.json({ success: true, data: { markdown: "# 正文", rawHtml, metadata: { statusCode: 200 } } }) };
  const result = await createRenderedReader("firecrawl-large-key", network)("https://public.example/large");
  assert.equal(result.source.bytes.length, Buffer.byteLength(rawHtml));
  await assert.rejects(serviceJson(new URL("https://api.tavily.com/search"), {}, undefined, network, "tavily"), /RESPONSE_TOO_LARGE/);
  await assert.rejects(createRenderedReader("firecrawl-large-key", network, 1024 * 1024)("https://public.example/large"), /RESPONSE_TOO_LARGE/);
});

test("动态读取额度不足保留已读静态原文与警告，取消仍然终止操作", async () => {
  const setup = (serviceFetch: typeof fetch) => {
    const tools = createResearchTools({ reader: { firecrawlApiKey: "limited-test-key" } }, false, { network: { resolve, serviceFetch,
      send: async () => new Response("<html><head><title>短文</title></head><body><p>已经读取到的静态正文。</p></body></html>", { headers: { "content-type": "text/html;charset=utf-8" } }),
    } });
    const tool = tools.find(item => item.name === "read_source")!;
    const ctx = { sessionManager: SessionManager.inMemory() } as unknown as Parameters<ToolDefinition["execute"]>[4];
    return (signal?: AbortSignal) => tool.execute("read", { url: "https://public.example/short" }, signal, undefined, ctx);
  };
  const result = await setup(async () => new Response("upstream secret", { status: 402 }))();
  const text = result.content[0]; assert.equal(text?.type, "text");
  const material = JSON.parse(text.type === "text" ? text.text : "");
  assert.ok(material.lines.some((line: { text: string }) => line.text.includes("已经读取到的静态正文")));
  assert.ok(material.warnings.some((warning: string) => warning.includes("已保留静态正文") && warning.includes("PROVIDER_QUOTA_EXCEEDED")));
  assert.equal(material.file.mediaType, "text/html"); assert.doesNotMatch(JSON.stringify(material), /upstream secret/);
  const abort = new AbortController();
  await assert.rejects(setup(async () => { abort.abort(); throw abort.signal.reason; })(abort.signal), /操作已取消/);
});
