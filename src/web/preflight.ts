import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { S3Client, HeadBucketCommand, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { loadResearchConfig } from "../research/config.js";
import { searchWeb } from "../research/search.js";
import { createCalculationRunner } from "../research/calculation-runner.js";
import { KeyCipher } from "../models/crypto.js";
import { searchTransport } from "./lifecycle.js";

/** 管理员显式运行；不调用模型，创建的探测对象和沙箱在检查后删除。 */
async function check() {
  const env = process.env;
  new KeyCipher(env.MODEL_ENCRYPTION_KEY ?? "");
  assert.ok(env.DATABASE_URL && !new URL(env.DATABASE_URL).hostname.includes("-pooler"), "数据库必须使用支持会话锁的直接连接");
  assert.ok(env.RESEARCH_S3_BUCKET && env.RESEARCH_S3_ACCESS_KEY_ID && env.RESEARCH_S3_SECRET_ACCESS_KEY, "缺少对象存储配置");
  const config = loadResearchConfig(env);
  assert.ok(config.search && config.sandbox, "发布需要搜索与计算服务");
  if (config.sandbox.provider !== "render") assert.ok(config.sandbox.image.includes("@sha256:"), "计算镜像必须固定 digest");
  const database = new Pool({ connectionString: env.DATABASE_URL, connectionTimeoutMillis: 10000, query_timeout: 10000 });
  try {
    const connection = await database.connect();
    try { await connection.query("SELECT pg_advisory_lock(58217,4)"); await connection.query("SELECT pg_advisory_unlock(58217,4)"); }
    finally { connection.release(); }
    console.log("数据库连接与会话锁通过");
  } finally { await database.end(); }
  const client = new S3Client({ region: env.RESEARCH_S3_REGION ?? "us-east-1", endpoint: env.RESEARCH_S3_ENDPOINT,
    forcePathStyle: env.RESEARCH_S3_FORCE_PATH_STYLE === "true", maxAttempts: 1,
    requestChecksumCalculation: "WHEN_REQUIRED", responseChecksumValidation: "WHEN_REQUIRED",
    credentials: { accessKeyId: env.RESEARCH_S3_ACCESS_KEY_ID, secretAccessKey: env.RESEARCH_S3_SECRET_ACCESS_KEY } });
  const object = { Bucket: env.RESEARCH_S3_BUCKET, Key: `_deployment_checks/${randomUUID()}` };
  try {
    await client.send(new HeadBucketCommand({ Bucket: object.Bucket }));
    try {
      await client.send(new PutObjectCommand({ ...object, Body: "consensus-deployment-check" }));
      const read = await client.send(new GetObjectCommand(object));
      assert.equal(await read.Body?.transformToString(), "consensus-deployment-check");
    } finally { await client.send(new DeleteObjectCommand(object)); }
    console.log("对象存储写入、读取与删除通过");
  } finally { client.destroy(); }
  const search = await searchWeb(config.search, { query: "OpenSandbox documentation", max_results: 2 }, AbortSignal.timeout(30000),
    { serviceFetch: searchTransport(env.SEARXNG_BASE_URL, env.SEARXNG_API_KEY) });
  assert.ok(search.results.length > 0, "搜索未返回可用来源");
  console.log("搜索认证与 JSON 查询通过");
  let saved = false, cleaned = false;
  const result = await createCalculationRunner(config.sandbox)({ code: "from pathlib import Path\nPath('/work/output/check.csv').write_text('value\\n42\\n')\nprint('calculation-ok')", materials: [], outputFiles: ["check.csv"] }, undefined, undefined, {
    readInput: async () => new Uint8Array(), execution() {}, interrupted() {},
    saveFile: async (_name, bytes) => { assert.equal(Buffer.from(bytes).toString(), "value\n42\n"); saved = true; },
    fileFailed: (_name, error) => { throw error; }, cleanup: status => { cleaned = status === "delete_accepted"; },
  });
  assert.ok(!result.error && result.text.includes("calculation-ok") && saved && cleaned, "计算、文件输出或删除请求检查失败");
  console.log("真实 Python、输出文件与资源清理接口检查通过");
}
check().catch(() => { console.error("部署资源检查失败。请检查最后通过项目之后的数据库、S3、搜索、计算服务和 TLS 配置；此命令不会输出凭据。"); process.exitCode = 1; });
