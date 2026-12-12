import { fork, type ChildProcess, type ForkOptions } from "node:child_process";
import { ResearchError, ResourceCleanupError } from "./errors.js";

export interface ParsedSource {
  title: string;
  text: string;
  mediaType: string;
  method: string;
  author?: string;
  publishedAt?: string;
  pages?: { page: number; text: string }[];
  warnings: string[];
}
export interface ParseRequest { bytes: Uint8Array; url: string; contentType: string; page?: number }
export interface PageImage { data: Uint8Array; width: number; height: number }

type StartParser = (path: URL, options: ForkOptions) => ChildProcess;

/** start 仅供应用测试观察子进程，不接收模型或 Web 请求中的值。 */
export function parseDocument(request: ParseRequest, signal?: AbortSignal, start: StartParser = fork): Promise<ParsedSource> {
  return runWorker(request, signal, start);
}
export function renderPdfPage(request: ParseRequest & { page: number }, signal?: AbortSignal): Promise<PageImage> {
  return runWorker(request, signal);
}

function runWorker<T>(request: ParseRequest, signal?: AbortSignal, start: StartParser = fork): Promise<T> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    // Node 24 可直接执行此处仅含可擦除类型的 .ts；构建后自然使用 .js。
    // 原生 PDF 渲染组件也在独立进程中，解析进程异常不会终止 Agent 服务。
    const worker = start(new URL(import.meta.url.endsWith(".ts") ? "./parse-worker.ts" : "./parse-worker.js", import.meta.url), {
      execArgv: ["--max-old-space-size=256"], serialization: "advanced", stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    });
    const deadline = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(30_000)]);
    let result: T;
    let hasResult = false, stopping = false, settled = false;
    let failure: unknown;
    let forceTimer: ReturnType<typeof setTimeout> | undefined;
    let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
    const release = () => {
      settled = true;
      deadline.removeEventListener("abort", abort);
      clearTimeout(forceTimer); clearTimeout(cleanupTimer);
      worker.off("message", receive); worker.off("error", failed); worker.off("close", closed);
    };
    const stop = (error?: unknown) => {
      if (settled) return;
      if (error !== undefined) failure = error;
      if (stopping) return;
      stopping = true;
      worker.kill();
      forceTimer = setTimeout(() => worker.kill("SIGKILL"), 1_000);
      cleanupTimer = setTimeout(() => {
        release();
        // 极端情况下退出无法确认，报告清理异常；迟到的进程错误仍需被消费。
        worker.on("error", () => {});
        reject(new ResourceCleanupError("PARSE_CLEANUP_FAILED", "无法确认解析进程已退出。", "暂停继续解析并请管理员检查进程状态。"));
      }, 5_000);
    };
    const abort = () => stop(deadline.reason);
    const receive = (message: { result?: T; error?: string }) => {
      if (stopping) return;
      if (message.error) stop(new ResearchError("PARSE_FAILED", message.error, "核对文件格式，使用完整且未加密的文件，或改用发布方提供的 HTML/CSV 版本。"));
      else { result = message.result!; hasResult = true; stop(); }
    };
    const failed = () => stop(new ResearchError("PARSE_FAILED", "文件解析失败或超过解析内存限制。", "选择较小文件，或改用发布方提供的 HTML/CSV 版本。"));
    const closed = () => {
      release();
      // close 确认进程及通信通道结束，随后才允许工具报告完成或取消。
      if (deadline.aborted) reject(deadline.reason);
      else if (failure !== undefined) reject(failure);
      else if (hasResult) resolve(result);
      else reject(new ResearchError("PARSE_STOPPED", "文件解析没有返回完整结果。", "选择较小文件或其他来源。"));
    };
    worker.once("message", receive); worker.on("error", failed); worker.once("close", closed);
    deadline.addEventListener("abort", abort, { once: true });
    if (deadline.aborted) { abort(); return; }
    try { worker.send(request, error => { if (error) failed(); }); } catch { failed(); }
  });
}
