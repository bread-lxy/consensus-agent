import { ConnectionConfig, Sandbox, SandboxApiException, type SandboxCreateOptions, type Execution, type ExecutionHandlers } from "@alibaba-group/opensandbox";
import { CodeInterpreter } from "@alibaba-group/opensandbox-code-interpreter";
import type { ResearchConfig } from "./config.js";
import type { Material } from "./workspace.js";
import { abortable, ResearchError, ResourceCleanupError } from "./errors.js";

import { SandboxLifecycle } from "./sandbox-lifecycle.js";
import { MAX_LOG_CHARS } from "./limits.js";
import type { CalculationRecord } from "./calculation.js";

export type PythonPhase = "preparing" | "uploading" | "running" | "collecting" | "cleaning_up";

export interface PythonInput { code: string; materials: Material[]; outputFiles: string[] }
export interface PythonOutput {
  text: string;
  error?: string;
}
/** 文件回调在删除沙箱前完成；普通文件失败由调用方逐项记录。 */
export interface PythonObserver {
  created?(id: string, service: string, expiresAt: string): Promise<void>;
  readInput(material: Material, signal: AbortSignal): Promise<Uint8Array>;
  execution(text: string, error?: string): void | Promise<void>;
  saveFile(name: string, bytes: Uint8Array, signal: AbortSignal): Promise<void>;
  fileFailed(name: string, error: unknown): void | Promise<void>;
  interrupted(error: unknown, text: string): void | Promise<void>;
  cleanup(status: CalculationRecord["cleanup"], error?: string): void | Promise<void>;
}
type SandboxHandle = Pick<Sandbox, "kill" | "close"> & {
  files: Pick<Sandbox["files"], "createDirectories" | "writeFiles" | "getFileInfo" | "readBytes">;
};
export interface SandboxDependencies {
  create?: (options: SandboxCreateOptions) => Promise<SandboxHandle>;
  interpreter?: (sandbox: SandboxHandle, signal: AbortSignal) => Promise<{ codes: Pick<CodeInterpreter["codes"], "run"> }>;
}

const MAX_FILE = 4 * 1024 * 1024;

export function createPythonRunner(config: NonNullable<ResearchConfig["sandbox"]>, dependencies: SandboxDependencies = {}, maximumFileBytes = MAX_FILE) {
  return async (input: PythonInput, signal?: AbortSignal, onProgress?: (phase: PythonPhase) => void, observer?: PythonObserver): Promise<PythonOutput> => {
    const outputLimit = new AbortController();
    const finished = new AbortController();
    const deadline = AbortSignal.any([...(signal ? [signal] : []), outputLimit.signal, finished.signal, AbortSignal.timeout(120_000)]);
    deadline.throwIfAborted();
    const lifecycle = new SandboxLifecycle(deadline, 20_000, async id => {
      await observer?.created?.(id, config.baseUrl, new Date(Date.now() + 300_000).toISOString());
    });
    const progress = (phase: PythonPhase) => { if (!deadline.aborted) onProgress?.(phase); };
    const connectionConfig = new ConnectionConfig({
      domain: config.baseUrl, apiKey: config.apiKey ?? "", requestTimeoutSeconds: 20,
      useServerProxy: true, disableMetrics: true, wakeRetryEnabled: false, endpointCacheDisabled: true,
    }).withTransportIfMissing();
    let sandbox: SandboxHandle | undefined;
    let killPromise: Promise<void> | undefined;
    const kill = () => killPromise ??= (async () => {
      const cleanup = lifecycle.cleanupDeadline();
      if (sandbox) {
        try { await abortable(sandbox.kill(), cleanup); }
        catch { cleanup.throwIfAborted(); await abortable(sandbox.kill(), cleanup); }
      }
      await abortable(lifecycle.remove(), cleanup);
    })();
    const fragments: string[] = [];
    try {
      progress("preparing");
      deadline.throwIfAborted();
      // 每次计算都创建干净沙箱，不挂载主机文件、不传入模型凭据、不保留隐式变量。
      sandbox = await (dependencies.create ?? Sandbox.create)({
        connectionConfig, adapterFactory: lifecycle, image: config.image, entrypoint: ["/opt/code-interpreter/code-interpreter.sh"],
        timeoutSeconds: 300, readyTimeoutSeconds: 30, signal: deadline,
        networkPolicy: { defaultAction: "deny", egress: [] },
        resource: { cpu: "1", memory: "1Gi" },
      });
      deadline.throwIfAborted();
      progress("uploading");
      deadline.throwIfAborted();
      await abortable(sandbox.files.createDirectories([{ path: "/work/input" }, { path: "/work/output" }]), deadline);
      deadline.throwIfAborted();
      const manifest = input.materials.map(material => ({
        material_id: material.id, title: material.title, kind: material.kind, url: material.url,
        sha256: material.sha256, text_path: `/work/input/${material.id}.txt`,
        text_scope: material.textScope ?? "full",
        original_path: material.file ? `/work/input/${material.id}.original` : undefined,
        media_type: material.mediaType,
      }));
      await abortable(sandbox.files.writeFiles([
        { path: "/work/input/manifest.json", data: JSON.stringify(manifest, null, 2) },
      ]), deadline);
      for (const material of input.materials) {
        deadline.throwIfAborted();
        await abortable(sandbox.files.writeFiles([{ path: `/work/input/${material.id}.txt`, data: material.text }]), deadline);
        if (material.file) {
          if (!observer) throw new ResearchError("FILE_READER_REQUIRED", "计算缺少文件读取接口。", "请管理员配置研究文件存储。");
          const bytes = await observer.readInput(material, deadline);
          deadline.throwIfAborted();
          await abortable(sandbox.files.writeFiles([{ path: `/work/input/${material.id}.original`, data: bytes }]), deadline);
        }
      }
      deadline.throwIfAborted();
      const interpreter = await (dependencies.interpreter ?? (async (value, abort) => CodeInterpreter.create(value as Sandbox, { signal: abort, readyTimeoutSeconds: 20 })))(sandbox, deadline);
      let size = 0;
      const collect = (text: string) => {
        if (deadline.aborted) return;
        size += text.length + (fragments.length ? 1 : 0);
        if (size > MAX_LOG_CHARS) {
          outputLimit.abort(new ResearchError("OUTPUT_TOO_LARGE", "计算输出超过 20 万字符。", "减少 print 输出或将结果保存为指定输出文件后重新运行。"));
          return;
        }
        fragments.push(text);
      };
      const handlers: ExecutionHandlers = {
        skipAccumulation: true,
        onStdout: message => collect(message.text),
        onStderr: message => collect(`[stderr] ${message.text}`),
        onResult: result => collect(result.text ?? ""),
      };
      deadline.throwIfAborted();
      progress("running");
      deadline.throwIfAborted();
      const execution: Execution = await abortable(interpreter.codes.run(input.code, { language: "python", signal: deadline, handlers }), deadline);
      deadline.throwIfAborted();
      const executionError = execution.error ? `${execution.error.name}: ${execution.error.value}\n${execution.error.traceback.join("\n")}`.slice(0, 6000) : undefined;
      await observer?.execution(fragments.join("\n"), executionError);
      let serviceFailure: SandboxApiException | undefined;
      if (input.outputFiles.length) {
        progress("collecting");
        for (const name of input.outputFiles) {
          deadline.throwIfAborted();
          try {
            const path = `/work/output/${name}`;
            const info = (await abortable(sandbox.files.getFileInfo([path]), deadline))[path];
            if (!info || info.type !== "file" || typeof info.size !== "number" || !Number.isSafeInteger(info.size) || info.size < 0 || info.size > maximumFileBytes) {
              throw new ResearchError("OUTPUT_FILE_INVALID", `输出文件 ${name} 不存在、不是普通文件或超过 ${maximumFileBytes} 字节。`, "在 /work/output 下保存指定文件，缩小文件大小后重新运行。");
            }
            deadline.throwIfAborted();
            // 范围读取同时限制实际下载大小，防止文件在检查后变大。
            const bytes = await abortable(sandbox.files.readBytes(path, { offset: 0, limit: maximumFileBytes + 1 }), deadline);
            if (bytes.length > maximumFileBytes) throw new ResearchError("OUTPUT_FILE_TOO_LARGE", `输出文件 ${name} 超过 ${maximumFileBytes} 字节。`, "减少输出内容后重新运行。");
            if (bytes.length !== info.size) throw new ResearchError("OUTPUT_FILE_INCOMPLETE", `输出文件 ${name} 未完整读取或大小发生变化。`, "确保代码及子进程完成写入后再结束计算，并重新生成此文件。");
            deadline.throwIfAborted();
            if (!observer) throw new ResearchError("FILE_SAVER_REQUIRED", "计算缺少文件转存接口。", "请管理员配置研究文件存储。");
            await observer.saveFile(name, bytes, deadline);
          } catch (error) {
            if (deadline.aborted) throw deadline.reason;
            if (!observer) throw error;
            await observer.fileFailed(name, error);
            if (error instanceof SandboxApiException) serviceFailure ??= error;
          }
        }
      }
      if (serviceFailure) throw serviceFailure;
      deadline.throwIfAborted();
      return {
        text: fragments.join("\n"),
        error: executionError,
      };
    } catch (error) {
      await observer?.interrupted(deadline.aborted ? deadline.reason : error, fragments.join("\n"));
      if (deadline.aborted) throw deadline.reason;
      throw error;
    } finally {
      let cleanupFailed = false;
      let cleanupError: unknown;
      try {
        progress("cleaning_up");
      } finally {
        // 停止尚未结束的数据请求，再用独立的 20 秒预算删除实例并关闭连接。
        finished.abort();
        try { await kill(); } catch (error) { cleanupFailed = true; cleanupError = error; }
        const cleanup = lifecycle.cleanupDeadline();
        const closed = await Promise.allSettled([
          abortable(Promise.resolve().then(() => sandbox?.close()), cleanup),
          abortable(Promise.resolve().then(() => connectionConfig.closeTransport()), cleanup),
        ]);
        if (cleanupError instanceof ResourceCleanupError) {
          await observer?.cleanup(cleanupError.code === "SANDBOX_CLEANUP_UNCONFIRMED" ? "unconfirmed" : "failed", cleanupError.message);
          throw cleanupError;
        }
        if (cleanupFailed || closed.some(result => result.status === "rejected")) {
          const error = new ResourceCleanupError("SANDBOX_CLEANUP_FAILED", "未能在清理时限内确认沙箱删除请求及客户端关闭完成；远端已设置 300 秒自动到期。", "暂停继续计算并请管理员检查实例状态和服务连接。");
          await observer?.cleanup("failed", error.message);
          throw error;
        }
        await observer?.cleanup(sandbox || lifecycle.hasKnownSandbox ? "delete_accepted" : "not_created");
      }
    }
  };
}
