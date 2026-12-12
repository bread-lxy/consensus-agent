import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mock, test } from "node:test";

const commit = "a".repeat(40);
const service = "srv-" + "b".repeat(20);
const owner = "tea-" + "c".repeat(20);
const names = ["RELEASE_SHA", "RENDER_API_KEY", "RENDER_SERVICE_ID", "RENDER_COMPUTE_SERVICE_ID", "RENDER_WORKSPACE_ID", "RENDER_DEPLOY_HOOK_URL", "RENDER_COMPUTE_DEPLOY_HOOK_URL"];

async function deploy(compute: boolean, env: Record<string, string>, status = 200) {
  const previous = Object.fromEntries(names.map(name => [name, process.env[name]]));
  const argv = process.argv, exitCode = process.exitCode;
  const calls: Array<{ url: string; init: RequestInit }> = [], errors: string[] = [];
  try {
    names.forEach(name => { delete process.env[name]; });
    Object.assign(process.env, { RELEASE_SHA: commit }, env);
    process.argv = [process.execPath, "deploy-render.mjs", ...(compute ? ["compute"] : [])];
    process.exitCode = undefined;
    mock.method(globalThis, "fetch", async (url: URL | string, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response("upstream-secret-must-not-be-logged", { status });
    });
    mock.method(console, "log", () => {});
    mock.method(console, "error", (message: unknown) => { errors.push(String(message)); });
    await import(new URL("../../scripts/deploy-render.mjs", import.meta.url).href + "?check=" + randomUUID());
    return { calls, errors, exitCode: process.exitCode };
  } finally {
    mock.restoreAll();
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name]; else process.env[name] = previous[name];
    }
    process.argv = argv; process.exitCode = exitCode;
  }
}

test("发布后端时只向 Render 发送已检查的完整提交", async () => {
  const result = await deploy(false, { RENDER_API_KEY: "test-only-key", RENDER_SERVICE_ID: service });
  assert.equal(result.exitCode, undefined);
  assert.equal(result.calls.length, 1);
  assert.equal(result.calls[0]!.url, `https://api.render.com/v1/services/${service}/deploys`);
  assert.deepEqual(JSON.parse(String(result.calls[0]!.init.body)), { commitId: commit });
  assert.equal(result.calls[0]!.init.redirect, "error");
});

test("发布计算时先保存固定镜像，再发布同一镜像", async () => {
  const result = await deploy(true, { RENDER_API_KEY: "test-only-key", RENDER_COMPUTE_SERVICE_ID: service, RENDER_WORKSPACE_ID: owner });
  assert.equal(result.exitCode, undefined);
  assert.equal(result.calls.length, 2);
  const image = `ghcr.io/bread-lxy/consensus-rsi-runner:pi-${commit}`;
  assert.equal(result.calls[0]!.init.method, "PATCH");
  assert.deepEqual(JSON.parse(String(result.calls[0]!.init.body)), { image: { imagePath: image, ownerId: owner }, autoDeployTrigger: "off" });
  assert.equal(result.calls[1]!.init.method, "POST");
  assert.deepEqual(JSON.parse(String(result.calls[1]!.init.body)), { imageUrl: image });
});

test("发布拒绝无效服务标识，不发送凭据", async () => {
  const result = await deploy(false, { RENDER_API_KEY: "test-only-key", RENDER_SERVICE_ID: "https://other.example" });
  assert.equal(result.exitCode, 1);
  assert.equal(result.calls.length, 0);
});

test("镜像配置失败时停止发布，错误正文不会进入日志", async () => {
  const result = await deploy(true, { RENDER_API_KEY: "test-only-key", RENDER_COMPUTE_SERVICE_ID: service, RENDER_WORKSPACE_ID: owner }, 401);
  assert.equal(result.exitCode, 1);
  assert.equal(result.calls.length, 1);
  assert.equal(result.errors.some(value => value.includes("upstream-secret") || value.includes("test-only-key")), false);
});

test("已有 Deploy Hook 使用固定计算镜像参数", async () => {
  const result = await deploy(true, { RENDER_COMPUTE_DEPLOY_HOOK_URL: "https://api.render.com/deploy/" + service + "?key=test-only-key" });
  assert.equal(result.exitCode, undefined);
  const url = new URL(result.calls[0]!.url);
  assert.equal(url.searchParams.get("imgURL"), `ghcr.io/bread-lxy/consensus-rsi-runner:pi-${commit}`);
  assert.equal(url.searchParams.has("ref"), false);
});
