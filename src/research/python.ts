import { ConnectionConfig, Sandbox, type SandboxCreateOptions, type Execution, type ExecutionHandlers } from "@alibaba-group/opensandbox";
import { CodeInterpreter } from "@alibaba-group/opensandbox-code-interpreter";
import type { ResearchConfig } from "./config.js";
import type { Material } from "./workspace.js";
import { abortable, ResearchError, ResourceCleanupError } from "./errors.js";

import { SandboxLifecycle } from "./sandbox-lifecycle.js";

export type PythonPhase = "preparing" | "uploading" | "running" | "collecting" | "cleaning_up";

export interface PythonInput { code: string; materials: Material[]; outputFiles: string[] }
export interface PythonOutput {
  text: string;
  error?: string;
  files: { name: string; bytes: Uint8Array }[];
}
type SandboxHandle = Pick<Sandbox, "kill" | "close"> & {
  files: Pick<Sandbox["files"], "createDirectories" | "writeFiles" | "getFileInfo" | "readBytes">;
};
export interface SandboxDependencies {
  create?: (options: SandboxCreateOptions) => Promise<SandboxHandle>;
  interpreter?: (sandbox: SandboxHandle, signal: AbortSignal) => Promise<{ codes: Pick<CodeInterpreter["codes"], "run"> }>;
}

const MAX_OUTPUT = 200_000;
const MAX_FILE = 4 * 1024 * 1024;

export function createPythonRunner(config: NonNullable<ResearchConfig["sandbox"]>, dependencies: SandboxDependencies = {}) {
  return async (input: PythonInput, signal?: AbortSignal, onProgress?: (phase: PythonPhase) => void): Promise<PythonOutput> => {
    const outputLimit = new AbortController();
    const finished = new AbortController();
    const deadline = AbortSignal.any([...(signal ? [signal] : []), outputLimit.signal, finished.signal, AbortSignal.timeout(120_000)]);
    deadline.throwIfAborted();
    const lifecycle = new SandboxLifecycle(deadline);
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
    const cancel = () => { if (sandbox) void kill().catch(() => {}); };
    deadline.addEventListener("abort", cancel, { once: true });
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
        original_path: material.original ? `/work/input/${material.id}.original` : undefined,
        media_type: material.mediaType,
      }));
      await abortable(sandbox.files.writeFiles([
        { path: "/work/input/manifest.json", data: JSON.stringify(manifest, null, 2) },
        ...input.materials.flatMap(material => [
          { path: `/work/input/${material.id}.txt`, data: material.text as string | Uint8Array },
          ...(material.original ? [{ path: `/work/input/${material.id}.original`, data: material.original }] : []),
        ]),
      ]), deadline);
      deadline.throwIfAborted();
      const interpreter = await (dependencies.interpreter ?? (async (value, abort) => CodeInterpreter.create(value as Sandbox, { signal: abort, readyTimeoutSeconds: 20 })))(sandbox, deadline);
      let size = 0;
      const fragments: string[] = [];
      const collect = (text: string) => {
        if (deadline.aborted) return;
        size += text.length;
        if (size > MAX_OUTPUT) {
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
      const execution: Execution = await interpreter.codes.run(input.code, { language: "python", signal: deadline, handlers });
      deadline.throwIfAborted();
      const files: PythonOutput["files"] = [];
      if (!execution.error && input.outputFiles.length) {
        progress("collecting");
        for (const name of input.outputFiles) {
          deadline.throwIfAborted();
          const path = `/work/output/${name}`;
          const info = (await abortable(sandbox.files.getFileInfo([path]), deadline))[path];
          if (!info || info.type !== "file" || typeof info.size !== "number" || info.size > MAX_FILE) {
            throw new ResearchError("OUTPUT_FILE_INVALID", `输出文件 ${name} 不存在、不是普通文件或超过 4 MiB。`, "在 /work/output 下保存指定文件，缩小文件大小后重新运行。");
          }
          deadline.throwIfAborted();
          // 范围读取同时限制实际下载大小，防止文件在检查后变大。
          const bytes = await abortable(sandbox.files.readBytes(path, { offset: 0, limit: MAX_FILE + 1 }), deadline);
          if (bytes.length > MAX_FILE) throw new ResearchError("OUTPUT_FILE_TOO_LARGE", `输出文件 ${name} 超过 4 MiB。`, "减少输出内容后重新运行。");
          files.push({ name, bytes });
        }
      }
      deadline.throwIfAborted();
      return {
        text: fragments.join("\n"), files,
        error: execution.error ? `${execution.error.name}: ${execution.error.value}\n${execution.error.traceback.join("\n")}`.slice(0, 6000) : undefined,
      };
    } catch (error) {
      if (deadline.aborted) throw deadline.reason;
      throw error;
    } finally {
      deadline.removeEventListener("abort", cancel);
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
        if (cleanupError instanceof ResourceCleanupError) throw cleanupError;
        if (cleanupFailed || closed.some(result => result.status === "rejected")) {
          throw new ResourceCleanupError("SANDBOX_CLEANUP_FAILED", "未能在清理时限内确认沙箱删除请求及客户端关闭完成；远端已设置 300 秒自动到期。", "暂停继续计算并请管理员检查实例状态和服务连接。");
        }
      }
    }
  };
}
