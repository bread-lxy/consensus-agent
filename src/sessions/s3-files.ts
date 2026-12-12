import { createHash, randomUUID } from "node:crypto";
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import type { FileLimits, FileRef, FileScope, FileStore, FileWrite } from "../research/file-store.js";
import { ResearchError } from "../research/errors.js";
import { PostgresSessionStore } from "./postgres.js";
import { SessionError } from "./types.js";

interface StoredFile { ref: FileRef; key: string }
export class S3FileStore implements FileStore {
  constructor(private readonly client: S3Client, private readonly bucket: string, private readonly store: PostgresSessionStore) {}
  async put(scope: FileScope, file: FileWrite, limits: FileLimits, signal?: AbortSignal): Promise<FileRef> {
    signal?.throwIfAborted();
    if (file.bytes.length > limits.maxFileBytes) throw new ResearchError("FILE_TOO_LARGE", "文件超过单文件大小限制。", "缩小文件后重新保存。");
    const bytes = Uint8Array.from(file.bytes);
    const ref: FileRef = { id: randomUUID(), name: file.name, mediaType: file.mediaType, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    const key = createHash("sha256").update(JSON.stringify([scope.ownerId, scope.sessionId])).digest("hex") + "/" + ref.id;
    // 先在同一会话行锁下预留容量，上传中的文件也计入总量。
    await this.store.transaction(async connection => {
      const session = await connection.query("SELECT id FROM research_sessions WHERE owner_id=$1 AND id=$2 FOR UPDATE", [scope.ownerId, scope.sessionId]);
      if (!session.rowCount) throw new SessionError("SESSION_NOT_FOUND", "当前用户没有该研究会话。");
      const used = Number((await connection.query("SELECT COALESCE(sum(size),0) AS used FROM research_files WHERE owner_id=$1 AND session_id=$2", [scope.ownerId, scope.sessionId])).rows[0].used);
      if (used + ref.size > limits.maxSessionBytes) throw new SessionError("FILE_STORAGE_FULL", "本会话文件总容量不足，已保存文件仍可使用。");
      await connection.query(`INSERT INTO research_files(owner_id,session_id,id,name,media_type,size,sha256,object_key,status)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,'uploading')`, [scope.ownerId, scope.sessionId, ref.id, ref.name, ref.mediaType, ref.size, ref.sha256, key]);
    });
    try {
      await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: bytes, ContentType: ref.mediaType, ContentLength: ref.size }),
        { abortSignal: AbortSignal.any([AbortSignal.timeout(60_000), ...(signal ? [signal] : [])]) });
      signal?.throwIfAborted();
      await this.store.transaction(async connection => {
        const published = await connection.query("UPDATE research_files SET status='ready',updated_at=clock_timestamp() WHERE owner_id=$1 AND session_id=$2 AND id=$3 AND status='uploading'", [scope.ownerId, scope.sessionId, ref.id]);
        if (!published.rowCount) throw new Error("File reservation expired");
      });
      return ref;
    } catch {
      // 请求失败时远端可能仍在写入；保留删除记录，等待后台再次清理迟到对象。
      await this.store.transaction(async connection => {
        await connection.query("UPDATE research_files SET status='deleting',updated_at=clock_timestamp() WHERE owner_id=$1 AND session_id=$2 AND id=$3", [scope.ownerId, scope.sessionId, ref.id]);
      }).catch(() => {});
      await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }), { abortSignal: AbortSignal.timeout(10_000) }).catch(() => {});
      throw new ResearchError("FILE_SAVE_FAILED", "文件未能完整保存到对象存储。", "已保存的其他文件仍可使用；稍后重试此文件。");
    }
  }
  private async find(scope: FileScope, id: string): Promise<StoredFile | undefined> {
    return this.store.transaction(async connection => {
      const row = (await connection.query("SELECT name,media_type,size,sha256,object_key FROM research_files WHERE owner_id=$1 AND session_id=$2 AND id=$3 AND status='ready'", [scope.ownerId, scope.sessionId, id])).rows[0];
      return row ? { ref: { id, name: row.name, mediaType: row.media_type, size: Number(row.size), sha256: row.sha256 }, key: row.object_key } : undefined;
    });
  }
  async read(scope: FileScope, id: string, signal?: AbortSignal): Promise<Uint8Array> {
    signal?.throwIfAborted();
    const file = await this.find(scope, id);
    if (!file) throw new ResearchError("FILE_NOT_FOUND", "当前用户和会话没有可读取的文件。", "文件可能已过期或尚未保存，请重新取得来源。");
    const controller = new AbortController();
    try {
      const result = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: file.key }),
        { abortSignal: AbortSignal.any([controller.signal, AbortSignal.timeout(60_000), ...(signal ? [signal] : [])]) });
      if (!result.Body || (result.ContentLength !== undefined && result.ContentLength !== file.ref.size)) throw new Error("File size mismatch");
      const chunks: Uint8Array[] = []; let size = 0;
      for await (const chunk of result.Body as AsyncIterable<Uint8Array>) {
        signal?.throwIfAborted(); size += chunk.length;
        if (size > file.ref.size) throw new Error("File size exceeded");
        chunks.push(chunk);
      }
      const bytes = Buffer.concat(chunks);
      if (size !== file.ref.size || createHash("sha256").update(bytes).digest("hex") !== file.ref.sha256) throw new Error("File digest mismatch");
      return bytes;
    } catch {
      signal?.throwIfAborted();
      throw new ResearchError("FILE_READ_FAILED", "文件暂时无法读取或完整性校验失败。", "使用已保存正文，或重新取得此文件。");
    } finally { controller.abort(); }
  }
  private async removeObject(scope: FileScope, id: string, key: string) {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }), { abortSignal: AbortSignal.timeout(10_000) });
    await this.store.transaction(async connection => { await connection.query("DELETE FROM research_files WHERE owner_id=$1 AND session_id=$2 AND id=$3", [scope.ownerId, scope.sessionId, id]); });
  }
  async delete(scope: FileScope, id: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const key = await this.store.transaction(async connection => (await connection.query("UPDATE research_files SET status='deleting',updated_at=clock_timestamp() WHERE owner_id=$1 AND session_id=$2 AND id=$3 RETURNING object_key", [scope.ownerId, scope.sessionId, id])).rows[0]?.object_key);
    if (key) await this.removeObject(scope, id, key);
  }
  /** 清理失败上传、显式删除及长期未登记到材料索引的对象。 */
  async cleanupIncomplete(olderThanMs = 3_600_000): Promise<number> {
    if (!Number.isSafeInteger(olderThanMs) || olderThanMs < 120_000) throw new Error("对象清理等待时间不得少于两分钟。");
    const rows = await this.store.transaction(async connection => (await connection.query(`SELECT f.owner_id,f.session_id,f.id,f.object_key FROM research_files f
      JOIN research_sessions s ON s.owner_id=f.owner_id AND s.id=f.session_id
      WHERE f.updated_at < clock_timestamp()-($1::bigint * interval '1 millisecond') AND (f.status <> 'ready' OR (
        NOT EXISTS(SELECT 1 FROM jsonb_array_elements(COALESCE(s.workspace->'materials','[]'::jsonb)) m WHERE m->'file'->>'id'=f.id::text)
        AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(COALESCE(s.checkpoint->'workspace'->'materials','[]'::jsonb)) m WHERE m->'file'->>'id'=f.id::text)))
      ORDER BY f.updated_at LIMIT 100`, [olderThanMs])).rows);
    let removed = 0;
    const deadline = Date.now() + 30_000;
    for (const row of rows) {
      if (Date.now() >= deadline) break;
      try {
        const claimed = await this.store.transaction(async connection => {
          const session = (await connection.query("SELECT workspace,checkpoint FROM research_sessions WHERE owner_id=$1 AND id=$2 FOR UPDATE", [row.owner_id, row.session_id])).rows[0];
          if (!session) return false;
          const referenced = [session.workspace, session.checkpoint?.workspace].some(snapshot =>
            snapshot?.materials?.some((material: { file?: { id: string } }) => material.file?.id === row.id));
          const updated = await connection.query(`UPDATE research_files SET status='deleting',updated_at=clock_timestamp()
            WHERE owner_id=$1 AND session_id=$2 AND id=$3 AND (status <> 'ready' OR $4::boolean = false)
            AND updated_at < clock_timestamp()-($5::bigint * interval '1 millisecond') RETURNING id`, [row.owner_id, row.session_id, row.id, referenced, olderThanMs]);
          return Boolean(updated.rowCount);
        });
        if (claimed) { await this.removeObject({ ownerId: row.owner_id, sessionId: row.session_id }, row.id, row.object_key); removed++; }
      } catch { /* 下次维护继续处理。 */ }
    }
    return removed;
  }
}
