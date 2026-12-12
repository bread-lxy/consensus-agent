import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { RenderComputeConfig } from "./config.js";
import type { PythonInput, PythonObserver, PythonOutput, PythonPhase } from "./python.js";
import { ResearchError, ResourceCleanupError, sandboxFailure } from "./errors.js";
import { MAX_LOG_CHARS } from "./limits.js";

const resultSchema = z.object({ text: z.string().max(MAX_LOG_CHARS), error: z.string().max(6000).optional() }).strict();
const createdSchema = z.object({ protocol: z.literal("consensus-python/1"), expiresAt: z.string().datetime(), leaseSeconds: z.literal(30) }).strict();

/** 限制实际读取字节，不能只相信远端 Content-Length。 */
async function readBytes(response: Response, maximum: number): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const parts: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maximum) throw new ResearchError("OUTPUT_TOO_LARGE", "计算服务返回内容超过容量限制。", "减少输出内容后重新运行。");
      parts.push(value);
    }
    return Buffer.concat(parts, size);
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

function endpoint(config: RenderComputeConfig, id: string, path = "") {
  return new URL(`v1/jobs/${encodeURIComponent(id)}${path}`, config.baseUrl.replace(/\/?$/, "/"));
}

async function request(config: RenderComputeConfig, id: string, path: string, init: RequestInit, transport: typeof fetch) {
  const response = await transport(endpoint(config, id, path), { ...init, redirect: "error",
    headers: { ...init.headers, Authorization: `Bearer ${config.apiKey}` } });
  if (!response.ok) {
    await response.body?.cancel();
    if (path.startsWith("/files/") && [404, 422].includes(response.status)) {
      throw new ResearchError("OUTPUT_FILE_INVALID", "指定输出文件不存在、不是普通文件或超过容量限制。", "在 /work/output 下保存符合要求的文件后重新运行。");
    }
    throw sandboxFailure(response.status);
  }
  return response;
}

/** DELETE 幂等，远端确认子进程退出、文件删除后才返回。 */
export async function deleteRenderCalculation(config: RenderComputeConfig, id: string, signal: AbortSignal, transport: typeof fetch = fetch) {
  const response = await request(config, id, "", { method: "DELETE", signal }, transport);
  await response.body?.cancel();
}

export function createRenderPythonRunner(config: RenderComputeConfig, maximumFileBytes = 4 * 1024 * 1024, transport: typeof fetch = fetch) {
  return async (input: PythonInput, signal?: AbortSignal, onProgress?: (phase: PythonPhase) => void, observer?: PythonObserver): Promise<PythonOutput> => {
    const leaseFailure = new AbortController(), leaseStop = new AbortController();
    const deadline = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(120_000), leaseFailure.signal]);
    let renewal: Promise<void> | undefined;
    deadline.throwIfAborted();
    const id = randomUUID(); let attempted = false, text = "";
    const progress = (phase: PythonPhase) => { if (!deadline.aborted) onProgress?.(phase); };
    const call = (path: string, init: RequestInit) => request(config, id, path, { ...init, signal: deadline }, transport);
    const upload = async (name: string, bytes: string | Uint8Array) => {
      deadline.throwIfAborted();
      const response = await call(`/input/${encodeURIComponent(name)}`, { method: "PUT", body: typeof bytes === "string" ? bytes : Buffer.from(bytes), headers: { "Content-Type": "application/octet-stream" } });
      await response.body?.cancel();
    };
    try {
      progress("preparing");
      // 请求前保存 ID：即使创建响应丢失，取消和中断恢复也有明确的清理对象。
      await observer?.created?.(id, config.baseUrl, new Date(Date.now() + 420_000).toISOString());
      deadline.throwIfAborted(); attempted = true;
      const created = createdSchema.parse(JSON.parse(Buffer.from(await readBytes(await call("", { method: "PUT", headers: { "X-Compute-Lease": "renewable" } }), 4096)).toString()));
      const leaseSignal = AbortSignal.any([deadline, leaseStop.signal]);
      // 独立请求续期；代理保留旧连接时，后端退出仍会使远端许可在 30 秒内失效。
      renewal = (async () => {
        try {
          for (;;) {
            await delay(5000, undefined, { signal: leaseSignal });
            const renew = async () => {
              const response = await request(config, id, "/heartbeat", { method: "POST",
                signal: AbortSignal.any([leaseSignal, AbortSignal.timeout(8000)]) }, transport);
              await response.body?.cancel();
            };
            try { await renew(); } catch { leaseSignal.throwIfAborted(); await renew(); }
          }
        } catch {
          if (!leaseSignal.aborted) leaseFailure.abort(new ResearchError("SANDBOX_LEASE_LOST", "计算服务运行许可续期失败。", "检查计算服务连接后重新运行。"));
        }
      })();
      await observer?.created?.(id, config.baseUrl, created.expiresAt);
      progress("uploading");
      await upload("manifest.json", JSON.stringify(input.materials.map(material => ({
        material_id: material.id, title: material.title, kind: material.kind, url: material.url, sha256: material.sha256,
        text_path: `/work/input/${material.id}.txt`, text_scope: material.textScope ?? "full",
        original_path: material.file ? `/work/input/${material.id}.original` : undefined, media_type: material.mediaType,
      })), null, 2));
      for (const material of input.materials) {
        await upload(`${material.id}.txt`, material.text);
        if (material.file) {
          if (!observer) throw new ResearchError("FILE_READER_REQUIRED", "计算缺少文件读取接口。", "请管理员配置研究文件存储。");
          await upload(`${material.id}.original`, await observer.readInput(material, deadline));
        }
      }
      progress("running");
      const result = resultSchema.parse(JSON.parse(Buffer.from(await readBytes(await call("/run", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: input.code }),
      }), MAX_LOG_CHARS * 6 + 40_000)).toString()));
      text = result.text;
      await observer?.execution(text, result.error);
      progress("collecting");
      let serviceFailure: unknown;
      for (const name of input.outputFiles) {
        deadline.throwIfAborted();
        let reading = true;
        try {
          const response = await call(`/files/${encodeURIComponent(name)}`, { method: "GET" });
          const bytes = await readBytes(response, maximumFileBytes);
          deadline.throwIfAborted();
          reading = false;
          if (!observer) throw new ResearchError("FILE_SAVER_REQUIRED", "计算缺少文件转存接口。", "请管理员配置研究文件存储。");
          await observer.saveFile(name, bytes, deadline);
        } catch (error) {
          if (deadline.aborted) throw deadline.reason;
          if (!observer) throw error;
          await observer.fileFailed(name, error);
          if (reading && (!(error instanceof ResearchError) || !["OUTPUT_FILE_INVALID", "OUTPUT_TOO_LARGE"].includes(error.code))) serviceFailure ??= error;
        }
      }
      if (serviceFailure) throw serviceFailure;
      deadline.throwIfAborted();
      return result;
    } catch (error) {
      await observer?.interrupted(deadline.aborted ? deadline.reason : error, text);
      throw deadline.aborted ? deadline.reason : error;
    } finally {
      leaseStop.abort();
      await renewal;
      try { progress("cleaning_up"); } finally {
        if (!attempted) await observer?.cleanup("not_created");
        else {
          const cleanup = AbortSignal.timeout(20_000);
          try {
            try { await deleteRenderCalculation(config, id, cleanup, transport); }
            catch { cleanup.throwIfAborted(); await deleteRenderCalculation(config, id, cleanup, transport); }
          } catch {
            const expiry = renewal ? "运行许可在停止续期 30 秒后失效，服务端另有 300 秒绝对上限。" : "服务端另有 300 秒绝对上限。";
            const error = new ResourceCleanupError("SANDBOX_CLEANUP_UNCONFIRMED", "未能确认计算进程与临时文件清理完成；" + expiry, "暂停继续计算并请管理员检查计算服务状态。");
            await observer?.cleanup("unconfirmed", error.message);
            throw error;
          }
          await observer?.cleanup("delete_accepted");
        }
      }
    }
  };
}
