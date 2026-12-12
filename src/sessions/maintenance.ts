import { ConnectionConfig, DefaultAdapterFactory, SandboxApiException } from "@alibaba-group/opensandbox";
import { createHash } from "node:crypto";
import type { ResearchConfig } from "../research/config.js";
import { deleteRenderCalculation } from "../research/render-python.js";
import { SessionError, type SessionStore } from "./types.js";

/** 只处理当前服务配置中的已知沙箱；拿不到会话执行锁时跳过活动会话。 */
export async function cleanupAbandonedSandboxes(store: SessionStore, sandbox?: ResearchConfig["sandbox"],
  remove?: (id: string) => Promise<void>): Promise<{ removed: number; failed: number }> {
  const result = { removed: 0, failed: 0 };
  if (!sandbox) return result;
  const connection = sandbox.provider === "render" ? undefined : new ConnectionConfig({ domain: sandbox.baseUrl, apiKey: sandbox.apiKey ?? "", requestTimeoutSeconds: 10, disableMetrics: true }).withTransportIfMissing();
  const lifecycle = connection && new DefaultAdapterFactory().createLifecycleStack({ connectionConfig: connection, lifecycleBaseUrl: connection.getBaseUrl() });
  const deadline = AbortSignal.timeout(30_000);
  const deleteSandbox = remove ?? (id => sandbox.provider === "render"
    ? deleteRenderCalculation(sandbox, id, AbortSignal.any([deadline, AbortSignal.timeout(10_000)]))
    : lifecycle!.sandboxes.deleteSandbox(id, AbortSignal.any([deadline, AbortSignal.timeout(10_000)])));
  try {
    for (const scope of await store.abandoned(100)) {
      if (deadline.aborted) break;
      let lease;
      try { lease = await store.acquire(scope); }
      catch (error) { if (!(error instanceof SessionError && error.code === "SESSION_BUSY")) result.failed++; continue; }
      try {
        const session = await store.load(scope), snapshot = session?.workspace;
        if (!snapshot) continue;
        let changed = false;
        for (const item of snapshot.materials) {
          const record = item.calculation;
          if (!record?.sandboxId || record.sandboxService !== sandbox.baseUrl || !["failed", "unconfirmed"].includes(record.cleanup)) continue;
          try { await deleteSandbox(record.sandboxId); }
          catch (error) { if (!(error instanceof SandboxApiException && error.statusCode === 404)) { result.failed++; changed = true; continue; } }
          record.cleanup = "delete_accepted"; delete record.cleanupError;
          item.text = JSON.stringify(record, null, 2); item.sha256 = createHash("sha256").update(item.text).digest("hex");
          changed = true; result.removed++;
        }
        if (changed) await store.workspace(scope, lease.token, snapshot);
      } finally { await lease.release(); }
    }
  } finally { await connection?.closeTransport(); }
  return result;
}
