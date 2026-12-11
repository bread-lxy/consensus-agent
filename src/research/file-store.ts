import { createHash, randomUUID } from "node:crypto";
import { ResearchError } from "./errors.js";

export interface FileScope { ownerId: string; sessionId: string }
export interface FileRef { id: string; name: string; mediaType: string; size: number; sha256: string }
export interface FileWrite { name: string; mediaType: string; bytes: Uint8Array }
export interface FileLimits { maxFileBytes: number; maxSessionBytes: number }

/** 云端实现须保证单个文件完整发布、按 scope 隔离，并在并发写入时原子检查总容量。
 * put 成功才返回可读引用；取消或失败不发布半个文件。凭据及物理路径不进入 FileRef。
 */
export interface FileStore {
  put(scope: FileScope, file: FileWrite, limits: FileLimits, signal?: AbortSignal): Promise<FileRef>;
  read(scope: FileScope, id: string, signal?: AbortSignal): Promise<Uint8Array>;
  delete(scope: FileScope, id: string, signal?: AbortSignal): Promise<void>;
}

/** 当前会话临时存储；无磁盘写入，不提供进程重启后的文件恢复。 */
export class MemoryFileStore implements FileStore {
  private readonly scopes = new Map<string, Map<string, { ref: FileRef; bytes: Uint8Array }>>();
  private key(scope: FileScope) { return JSON.stringify([scope.ownerId, scope.sessionId]); }
  async put(scope: FileScope, file: FileWrite, limits: FileLimits, signal?: AbortSignal): Promise<FileRef> {
    signal?.throwIfAborted();
    if (file.bytes.byteLength > limits.maxFileBytes) throw new ResearchError("FILE_TOO_LARGE", `文件 ${file.name} 超过单文件 ${limits.maxFileBytes} 字节限制。`, "缩小文件后重新生成。");
    const key = this.key(scope), files = this.scopes.get(key) ?? new Map();
    const used = [...files.values()].reduce((sum, entry) => sum + entry.ref.size, 0);
    if (used + file.bytes.byteLength > limits.maxSessionBytes) throw new ResearchError("FILE_STORAGE_FULL", "本会话文件总容量不足。", "已保存文件仍可使用；缩小新文件或在新的研究会话中处理。");
    const bytes = Uint8Array.from(file.bytes);
    const ref: FileRef = { id: randomUUID(), name: file.name, mediaType: file.mediaType, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
    // 检查与发布之间没有 await；并发调用不能共同占用同一份剩余容量。
    signal?.throwIfAborted();
    files.set(ref.id, { ref, bytes }); this.scopes.set(key, files);
    return { ...ref };
  }
  async read(scope: FileScope, id: string, signal?: AbortSignal): Promise<Uint8Array> {
    signal?.throwIfAborted();
    const entry = this.scopes.get(this.key(scope))?.get(id);
    if (!entry) throw new ResearchError("FILE_NOT_FOUND", "当前用户和会话没有可读取的文件。", "文件可能尚未恢复或已经过期；重新取得来源或重新计算。");
    return Uint8Array.from(entry.bytes);
  }
  async delete(scope: FileScope, id: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted(); this.scopes.get(this.key(scope))?.delete(id);
  }
}
