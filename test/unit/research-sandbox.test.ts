import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { ConnectionConfig } from "@alibaba-group/opensandbox";
import { SandboxLifecycle } from "../../src/research/sandbox-lifecycle.js";
import { createPythonRunner } from "../../src/research/python.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
async function localServer(t: TestContext, handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
function connection(domain: string) {
  return new ConnectionConfig({ domain, apiKey: "", disableMetrics: true, wakeRetryEnabled: false, endpointCacheDisabled: true }).withTransportIfMissing();
}

for (const mode of ["upload", "download"] as const) {
  test(`官方文件适配器：取消 ${mode} 实际断开 HTTP 连接`, { timeout: 15_000 }, async t => {
    const started = deferred(), closed = deferred();
    let requests = 0;
    const url = await localServer(t, (request, response) => {
      requests++; request.resume();
      response.once("close", closed.resolve);
      if (mode === "download") { response.writeHead(200, { "content-type": "application/octet-stream" }); response.write("partial"); }
      started.resolve();
    });
    const config = connection(url), controller = new AbortController();
    const factory = new SandboxLifecycle(controller.signal);
    const { files } = factory.createExecdStack({ connectionConfig: config, execdBaseUrl: url });
    try {
      const operation = mode === "upload"
        ? files.writeFiles([{ path: "/work/input/a.txt", data: "a" }, { path: "/work/input/b.txt", data: "b" }])
        : files.readBytes("/work/output/result.csv");
      const rejected = assert.rejects(operation);
      await started.promise; controller.abort();
      await rejected; await closed.promise;
      assert.equal(requests, 1);
    } finally { controller.abort(); await config.closeTransport(); }
  });
}

test("取消工作后仍可删除沙箱，重复清理共享同一个删除请求", { timeout: 15_000 }, async t => {
  const paths: string[] = [];
  const url = await localServer(t, (request, response) => {
    paths.push(`${request.method} ${request.url}`); request.resume(); response.writeHead(204); response.end();
  });
  const config = connection(url), controller = new AbortController();
  const factory = new SandboxLifecycle(controller.signal);
  const { sandboxes } = factory.createLifecycleStack({ connectionConfig: config, lifecycleBaseUrl: config.getBaseUrl() });
  try {
    controller.abort();
    await Promise.all([sandboxes.deleteSandbox("test-id"), sandboxes.deleteSandbox("test-id")]);
    assert.deepEqual(paths, ["DELETE /v1/sandboxes/test-id"]);
  } finally { await config.closeTransport(); }
});

test("沙箱删除重试共享清理时限，超时断开正在等待的连接", { timeout: 15_000 }, async t => {
  const closed = deferred();
  let requests = 0;
  const url = await localServer(t, (request, response) => {
    requests++; request.resume();
    if (requests === 1) { response.writeHead(503, { "content-type": "application/json" }); response.end("{}"); }
    else { response.once("close", closed.resolve); response.writeHead(200, { "content-type": "application/json" }); response.write("{"); }
  });
  const config = connection(url);
  const factory = new SandboxLifecycle(new AbortController().signal, 200);
  const { sandboxes } = factory.createLifecycleStack({ connectionConfig: config, lifecycleBaseUrl: config.getBaseUrl() });
  try {
    await assert.rejects(sandboxes.deleteSandbox("test-id"), { name: "TimeoutError" });
    await closed.promise;
    assert.equal(requests, 2);
  } finally { await config.closeTransport(); }
});

for (const knownId of [false, true]) {
  test(`创建沙箱期间取消：${knownId ? "等待已知实例的删除请求" : "保留实例状态未确认的信息"}`, { timeout: 15_000 }, async t => {
    const started = deferred(), closed = deferred(), deleteStarted = deferred(), allowDelete = deferred();
    let deleted = false, cancelledPath: string | undefined;
    const url = await localServer(t, (request, response) => {
      request.resume();
      if (knownId && request.method === "POST") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ id: "test-id", createdAt: "2026-01-01T00:00:00Z" })); return;
      }
      if (request.method === "DELETE") {
        deleteStarted.resolve();
        void allowDelete.promise.then(() => { deleted = true; response.writeHead(204); response.end(); }); return;
      }
      cancelledPath = request.url;
      response.once("close", closed.resolve); started.resolve();
    });
    const controller = new AbortController();
    const run = createPythonRunner({ baseUrl: url, image: "test-image:1" });
    let ended = false;
    const operation = run({ code: "print(1)", materials: [], outputFiles: [] }, controller.signal).finally(() => { ended = true; });
    const rejected = assert.rejects(operation, knownId ? { name: "AbortError" } : /SANDBOX_CLEANUP_UNCONFIRMED/);
    await started.promise; controller.abort();
    if (knownId) {
      await deleteStarted.promise;
      assert.equal(ended, false); allowDelete.resolve();
    }
    await rejected; await closed.promise;
    assert.equal(deleted, knownId);
    assert.match(cancelledPath!, knownId ? /\/endpoints\// : /\/sandboxes$/);
  });
}

test("创建响应丢失时报告远端实例状态未确认", { timeout: 15_000 }, async t => {
  const url = await localServer(t, (request, _response) => { request.resume(); request.socket.destroy(); });
  const run = createPythonRunner({ baseUrl: url, image: "test-image:1" });
  await assert.rejects(run({ code: "print(1)", materials: [], outputFiles: [] }), /SANDBOX_CLEANUP_UNCONFIRMED/);
});
