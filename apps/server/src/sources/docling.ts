import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { DownloadResult } from "./http.js";
import { SourceError } from "./http.js";
import type { ParsedDocument } from "./index.js";

const Output = z.object({
  ok: z.boolean(),
  code: z.string().optional(),
  content: z.string().max(8000000).optional(),
  locators: z
    .array(
      z.object({
        kind: z.enum(["text", "table"]),
        ref: z.string(),
        pages: z.array(z.number().int().positive()),
        start: z.number().int().nonnegative(),
        end: z.number().int().nonnegative(),
        cells: z
          .array(
            z.object({
              row: z.number().int(),
              column: z.number().int(),
              text: z.string(),
            }),
          )
          .optional(),
      }),
    )
    .max(100000)
    .optional(),
  pageCount: z.number().int().nonnegative().optional(),
});

/** Docling owns PDF layout and OCR. Node owns process lifetime and storage bounds. */
export async function parseWithDocling(
  source: DownloadResult,
  options: {
    dataDir: string;
    signal?: AbortSignal;
    timeoutMs?: number;
    python?: string;
  },
): Promise<ParsedDocument> {
  if (!isAbsolute(options.dataDir))
    throw new SourceError(
      "Docling 缓存目录必须为绝对路径",
      "INVALID_DATA_PATH",
    );
  options.signal?.throwIfAborted();
  const directory = join(options.dataDir, "docling");
  const cache = join(directory, "cache");
  const temporary = join(cache, "tmp");
  await mkdir(temporary, { recursive: true });
  const input = join(directory, `${randomUUID()}.pdf`);
  try {
    await writeFile(input, source.bytes, {
      flag: "wx",
      signal: options.signal,
    });
    return await new Promise<ParsedDocument>((resolve, reject) => {
      const child = spawn(
        options.python ?? process.env.DOCLING_PYTHON ?? "python",
        [fileURLToPath(new URL("./docling-worker.py", import.meta.url)), input],
        {
          windowsHide: true,
          stdio: ["ignore", "pipe", "ignore"],
          env: {
            ...process.env,
            PYTHONIOENCODING: "utf-8",
            HF_HOME: join(cache, "huggingface"),
            HF_HUB_CACHE: join(cache, "huggingface", "hub"),
            HUGGINGFACE_HUB_CACHE: join(cache, "huggingface", "hub"),
            HF_DATASETS_CACHE: join(cache, "huggingface", "datasets"),
            TEMP: temporary,
            TMP: temporary,
            TMPDIR: temporary,
            TORCH_HOME: join(cache, "torch"),
            XDG_CACHE_HOME: cache,
            DOCLING_CACHE_DIR: cache,
            EASYOCR_MODULE_PATH: join(cache, "easyocr"),
          },
        },
      );
      let finished = false;
      let closed = false;
      let size = 0;
      const chunks: Buffer[] = [];
      const finish = (error?: Error, value?: ParsedDocument) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", abort);
        const complete = () => (error ? reject(error) : resolve(value!));
        if (closed || !child.pid) {
          if (!closed) child.kill();
          complete();
        } else if (process.platform === "win32") {
          // Windows venv launchers create a Python child; terminate only this process tree.
          execFile(
            join(
              process.env.SystemRoot ?? "C:\\Windows",
              "System32",
              "taskkill.exe",
            ),
            ["/PID", String(child.pid), "/T", "/F"],
            { windowsHide: true, timeout: 5000 },
            () => complete(),
          );
        } else {
          child.once("close", complete);
          child.kill("SIGKILL");
        }
      };
      const abort = () =>
        finish(new SourceError("Docling 解析已取消", "ABORTED"));
      const timer = setTimeout(
        () => finish(new SourceError("Docling 解析超时", "SOURCE_TIMEOUT")),
        options.timeoutMs ?? 120000,
      );
      timer.unref();
      options.signal?.addEventListener("abort", abort, { once: true });
      if (options.signal?.aborted) abort();
      child.on("error", () =>
        finish(
          new SourceError(
            "Docling Python 环境不可用，请配置 DOCLING_PYTHON",
            "DOCLING_NOT_INSTALLED",
          ),
        ),
      );
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 16 * 1024 * 1024)
          return finish(
            new SourceError("Docling 解析结果超过大小限制", "SOURCE_TOO_LARGE"),
          );
        chunks.push(chunk);
      });
      child.on("close", () => {
        closed = true;
        if (finished) return;
        try {
          const output = Output.parse(
            JSON.parse(Buffer.concat(chunks).toString("utf8")),
          );
          if (!output.ok)
            return finish(
              new SourceError(
                output.code === "DOCLING_NOT_INSTALLED"
                  ? "请在独立 Python 环境安装指定版本的 Docling"
                  : "Docling 无法完成该文档的解析",
                output.code ?? "PARSE_FAILED",
              ),
            );
          if (!output.content?.trim())
            return finish(
              new SourceError("Docling 未提取到有效正文", "EMPTY_SOURCE"),
            );
          finish(undefined, {
            title: new URL(source.url).pathname.split("/").at(-1) || "PDF",
            publisher: new URL(source.url).hostname,
            publishedAt: null,
            content: output.content,
            kind: "pdf",
            metadata: {
              extractionMethod: "docling",
              locators: output.locators ?? [],
              pageCount: output.pageCount ?? 0,
              publicationDateStatus: "unknown",
            },
          });
        } catch {
          finish(new SourceError("Docling 返回的数据格式无效", "PARSE_FAILED"));
        }
      });
    });
  } finally {
    await unlink(input).catch(() => undefined);
  }
}
