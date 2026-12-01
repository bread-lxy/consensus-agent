import { fork } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import {
  type DownloadResult,
  downloadPublicSource,
  SourceError,
} from "./http.js";

export {
  isPublicAddress,
  resolvePublicTarget,
  SourceError,
  validateSourceUrl,
} from "./http.js";

export interface SourceDocument {
  url: string;
  title: string;
  publisher: string;
  publishedAt: string | null;
  retrievedAt: string;
  content: string;
  contentHash: string;
  kind: "web" | "pdf" | "data";
  rawPath: string;
  metadata: Record<string, unknown>;
}
export interface FetchSourceOptions {
  dataDir: string;
  signal?: AbortSignal;
  maxBytes?: number;
  timeoutMs?: number;
  /** Use the official layout/OCR parser for PDF documents. */
  docling?: boolean;
}
export interface ParsedDocument {
  title: string;
  publisher: string;
  publishedAt: string | null;
  content: string;
  kind: "web" | "pdf" | "data";
  metadata: Record<string, unknown>;
}
/** A separate process isolates native PDF libraries and keeps parsing cancellable. */
export async function parseSourceDocument(
  source: DownloadResult,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<ParsedDocument> {
  options.signal?.throwIfAborted();
  return new Promise<ParsedDocument>((resolveResult, reject) => {
    const worker = fork(new URL("./parse-worker.mjs", import.meta.url), [], {
      execArgv: ["--max-old-space-size=256"],
      serialization: "advanced",
      windowsHide: true,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    let finished = false;
    const finish = (error?: Error, document?: ParsedDocument) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
      worker.kill();
      if (error) reject(error);
      else resolveResult(document!);
    };
    const abort = () => finish(new SourceError("来源解析已取消", "ABORTED"));
    const timer = setTimeout(
      () => finish(new SourceError("来源解析超时", "SOURCE_TIMEOUT")),
      options.timeoutMs ?? 45_000,
    );
    timer.unref();
    options.signal?.addEventListener("abort", abort, { once: true });
    worker.once(
      "message",
      (result: {
        ok: boolean;
        document?: ParsedDocument;
        error?: { message: string; code: string };
      }) => {
        if (result.ok && result.document) finish(undefined, result.document);
        else
          finish(
            new SourceError(
              result.error?.message ?? "来源解析失败",
              result.error?.code ?? "PARSE_FAILED",
            ),
          );
      },
    );
    worker.once("error", (error) =>
      finish(
        new SourceError("来源解析进程失败", "PARSE_FAILED", {
          cause: error.message,
        }),
      ),
    );
    worker.once("exit", (code) => {
      if (!finished)
        finish(
          new SourceError("来源解析进程提前结束", "PARSE_FAILED", { code }),
        );
    });
    worker.send(source, (error) => {
      if (error) finish(error);
    });
  });
}
/** Stores the downloaded document by its SHA-256 hash; callers bind it to a task and evidence cohort. */
export async function fetchSource(
  url: string,
  options: FetchSourceOptions,
): Promise<SourceDocument> {
  if (!isAbsolute(options.dataDir))
    throw new SourceError("来源存储目录必须是绝对路径", "INVALID_DATA_PATH");
  const maxBytes = options.maxBytes ?? 10 * 1024 * 1024;
  const timeoutMs = options.timeoutMs ?? (options.docling ? 180_000 : 45_000);
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > 50 * 1024 * 1024
  )
    throw new SourceError(
      "来源大小限制必须介于 1 字节和 50 MiB",
      "INVALID_LIMIT",
    );
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 180_000)
    throw new SourceError("来源超时必须介于 1 和 180000 毫秒", "INVALID_LIMIT");
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(new SourceError("读取来源超时", "SOURCE_TIMEOUT")),
    timeoutMs,
  );
  timeout.unref();
  const abort = () =>
    controller.abort(
      options.signal?.reason ?? new SourceError("读取来源已取消", "ABORTED"),
    );
  options.signal?.addEventListener("abort", abort, { once: true });
  if (options.signal?.aborted) abort();
  try {
    const downloaded = await downloadPublicSource(url, {
      signal: controller.signal,
      maxBytes,
    });
    controller.signal.throwIfAborted();
    const isPdf =
      downloaded.contentType.toLowerCase().includes("pdf") ||
      downloaded.bytes.subarray(0, 5).toString() === "%PDF-";
    const parsed =
      options.docling && isPdf
        ? await (await import("./docling.js")).parseWithDocling(downloaded, {
            dataDir: options.dataDir,
            signal: controller.signal,
            timeoutMs,
          })
        : await parseSourceDocument(downloaded, {
            signal: controller.signal,
            timeoutMs,
          });
    controller.signal.throwIfAborted();
    const contentHash = createHash("sha256")
      .update(parsed.content, "utf8")
      .digest("hex");
    const rawHash = createHash("sha256").update(downloaded.bytes).digest("hex");
    const directory = join(
      resolve(options.dataDir),
      "sources",
      rawHash.slice(0, 2),
    );
    await mkdir(directory, { recursive: true });
    const extension =
      parsed.kind === "pdf"
        ? ".pdf"
        : parsed.kind === "data"
          ? parsed.metadata.format === "csv"
            ? ".csv"
            : ".json"
          : downloaded.contentType.startsWith("text/plain")
            ? ".txt"
            : ".html";
    const rawPath = join(directory, rawHash + extension);
    const temporaryPath = join(
      directory,
      rawHash + "." + randomUUID() + ".tmp",
    );
    try {
      await writeFile(temporaryPath, downloaded.bytes, {
        flag: "wx",
        signal: controller.signal,
      });
      controller.signal.throwIfAborted();
      await rename(temporaryPath, rawPath);
    } finally {
      await unlink(temporaryPath).catch(() => undefined);
    }
    const document: SourceDocument = {
      ...parsed,
      url: downloaded.url,
      retrievedAt: new Date().toISOString(),
      contentHash,
      rawPath,
      metadata: {
        ...parsed.metadata,
        requestedUrl: url,
        redirectChain: downloaded.redirectChain,
        contentType: downloaded.contentType,
        rawHash,
        bytes: downloaded.bytes.length,
        ...downloaded.headers,
      },
    };
    // Metadata is request-specific (same bytes can come from different URLs); callers persist this record.
    return document;
  } catch (error) {
    if (controller.signal.aborted) {
      const reason: unknown = controller.signal.reason;
      throw reason instanceof SourceError
        ? reason
        : new SourceError("读取来源已取消", "ABORTED");
    }
    if (error instanceof SourceError) throw error;
    throw new SourceError("读取或解析来源失败", "SOURCE_FAILED", {
      cause: error instanceof Error ? error.message : String(error),
    });
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", abort);
  }
}
