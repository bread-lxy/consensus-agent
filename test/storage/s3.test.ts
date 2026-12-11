import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { S3Client, CreateBucketCommand, DeleteBucketCommand, ListObjectsV2Command, DeleteObjectsCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { PostgresSessionStore } from "../../src/sessions/postgres.js";
import { S3FileStore } from "../../src/sessions/s3-files.js";
import { ResearchWorkspace } from "../../src/research/workspace.js";
import { defaultResearchLimits } from "../../src/research/limits.js";

const database = process.env.TEST_DATABASE_URL, endpoint = process.env.TEST_S3_ENDPOINT;
if (!database || !new URL(database).pathname.endsWith("_test") || !endpoint) throw new Error("对象存储测试需要独立 TEST_DATABASE_URL（以 _test 结尾）与 TEST_S3_ENDPOINT。");
const schema = "pi_files_test_" + randomUUID().replaceAll("-", ""), bucket = "pi-test-" + randomUUID();
const admin = new Pool({ connectionString: database });
const pool = new Pool({ connectionString: database, options: "-c search_path=" + schema, max: 8, statement_timeout: 5000, query_timeout: 10_000 });
const client = new S3Client({ endpoint, region: "us-east-1", forcePathStyle: true, maxAttempts: 1,
  requestChecksumCalculation: "WHEN_REQUIRED", responseChecksumValidation: "WHEN_REQUIRED",
  credentials: { accessKeyId: process.env.TEST_S3_ACCESS_KEY_ID ?? "pi_test", secretAccessKey: process.env.TEST_S3_SECRET_ACCESS_KEY ?? "pi_test_only" } });
const store = new PostgresSessionStore(pool), files = new S3FileStore(client, bucket, store);
before(async () => {
  await admin.query("CREATE SCHEMA " + schema);
  await pool.query(await readFile(new URL("../../migrations/002_research_sessions.sql", import.meta.url), "utf8"));
  await client.send(new CreateBucketCommand({ Bucket: bucket }));
});
after(async () => {
  try {
    const objects = await client.send(new ListObjectsV2Command({ Bucket: bucket }));
    if (objects.Contents?.length) await client.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: objects.Contents.map(item => ({ Key: item.Key! })) } }));
    await client.send(new DeleteBucketCommand({ Bucket: bucket }));
  } finally { client.destroy(); await pool.end(); await admin.query("DROP SCHEMA " + schema + " CASCADE"); await admin.end(); }
});
async function create() { const scope = { ownerId: randomUUID(), sessionId: randomUUID() }; await store.create({ scope, limits: defaultResearchLimits, researchContext: {} }); return scope; }
const file = (text: string) => ({ name: "data.csv", mediaType: "text/csv", bytes: Buffer.from(text) });

test("真实 S3 与 PostgreSQL：并发容量预留、完整读取及用户隔离", async () => {
  const scope = await create(), limits = { maxFileBytes: 4, maxSessionBytes: 6 };
  const results = await Promise.allSettled([files.put(scope, file("1234"), limits), files.put(scope, file("5678"), limits)]);
  const saved = results.find(result => result.status === "fulfilled");
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1); assert.ok(saved && saved.status === "fulfilled");
  assert.equal((await files.read(scope, saved.value.id)).length, 4);
  await assert.rejects(files.read({ ...scope, ownerId: "other" }, saved.value.id), /FILE_NOT_FOUND/);
  await files.delete({ ...scope, ownerId: "other" }, saved.value.id);
  assert.equal((await files.read(scope, saved.value.id)).length, 4);
  await files.delete(scope, saved.value.id);
  await assert.rejects(files.read(scope, saved.value.id), /FILE_NOT_FOUND/);
  await files.put(scope, file("abcd"), limits);
});

test("真实 S3：内容损坏可以检测，恢复材料引用后仍可读取原始字节", async () => {
  const scope = await create(), lease = await store.acquire(scope);
  try {
    const workspace = new ResearchWorkspace(scope, files);
    const material = await workspace.addFile({ kind: "source", title: "data", text: "a\n1" }, file("a\n1"), 1024);
    await store.workspace(scope, lease.token, workspace.exportState());
    const restored = new ResearchWorkspace(scope, files);
    restored.restoreState((await store.load(scope))!.workspace!);
    assert.equal(Buffer.from(await restored.readFile(restored.get(material.id))).toString(), "a\n1");
    const key = (await pool.query("SELECT object_key FROM research_files WHERE id=$1", [material.file!.id])).rows[0].object_key;
    await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: "a\n2" }));
    await assert.rejects(files.read(scope, material.file!.id), /FILE_READ_FAILED/);
  } finally { await lease.release(); }
});

test("真实 S3：取消不发布对象；清理孤立对象时保留材料引用", async () => {
  const scope = await create(), lease = await store.acquire(scope);
  try {
    await assert.rejects(files.put(scope, file("a"), { maxFileBytes: 10, maxSessionBytes: 100 }, AbortSignal.abort()));
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM research_files WHERE session_id=$1", [scope.sessionId])).rows[0].count, 0);
    const orphan = await files.put(scope, file("orphan"), { maxFileBytes: 10, maxSessionBytes: 100 });
    const workspace = new ResearchWorkspace(scope, files);
    const material = await workspace.addFile({ kind: "source", title: "kept", text: "kept" }, file("kept"), 100);
    await store.workspace(scope, lease.token, workspace.exportState());
    await pool.query("UPDATE research_files SET updated_at=clock_timestamp()-interval '2 hours' WHERE session_id=$1", [scope.sessionId]);
    assert.equal(await files.cleanupIncomplete(), 1);
    await assert.rejects(files.read(scope, orphan.id), /FILE_NOT_FOUND/);
    assert.equal(Buffer.from(await files.read(scope, material.file!.id)).toString(), "kept");
  } finally { await lease.release(); }
});

test("真实 S3：上传响应丢失后保留清理记录，后台删除迟到对象", async () => {
  const scope = await create();
  client.middlewareStack.add((next, context) => async args => {
    const response = await next(args);
    if (context.commandName === "PutObjectCommand") throw new Error("Simulated response loss after upload");
    return response;
  }, { step: "deserialize", name: "loseUploadResponse" });
  try {
    await assert.rejects(files.put(scope, file("late"), { maxFileBytes: 10, maxSessionBytes: 10 }), /FILE_SAVE_FAILED/);
  } finally { client.middlewareStack.remove("loseUploadResponse"); }
  const row = (await pool.query("SELECT id,object_key,status FROM research_files WHERE session_id=$1", [scope.sessionId])).rows[0];
  assert.equal(row.status, "deleting");
  await assert.rejects(files.read(scope, row.id), /FILE_NOT_FOUND/);
  // 模拟取消后服务端才完成写入；登记的对象路径仍可供后台再次删除。
  await client.send(new PutObjectCommand({ Bucket: bucket, Key: row.object_key, Body: "late" }));
  await pool.query("UPDATE research_files SET updated_at=clock_timestamp()-interval '2 hours' WHERE id=$1", [row.id]);
  assert.equal(await files.cleanupIncomplete(), 1);
  const objects = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: row.object_key }));
  assert.equal(objects.Contents?.length ?? 0, 0);
  assert.equal((await pool.query("SELECT count(*)::int AS count FROM research_files WHERE id=$1", [row.id])).rows[0].count, 0);
});
