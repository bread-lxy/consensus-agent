import { setTimeout } from "node:timers/promises";
import type { WebStore } from "./store.js";
import { WebError } from "./errors.js";

/** Render 先探测新进程，再通知旧进程退出。监听端口与执行权因此分开管理。 */
export async function acquireExecution(store: WebStore, signal: AbortSignal, acquired: () => void, intervalMs = 1000) {
  while (!signal.aborted) {
    try {
      await store.start();
      if (!signal.aborted) acquired();
      return;
    } catch (error) {
      if (!(error instanceof WebError) || error.code !== "WEB_INSTANCE_BUSY") throw error;
      await setTimeout(intervalMs, undefined, { signal }).catch(error => { if (!signal.aborted) throw error; });
    }
  }
}

/** 认证头只发往管理员配置的搜索地址；保持原有取消和禁止跳转设置。 */
export function searchTransport(baseUrl: string | undefined, key: string | undefined, transport: typeof fetch = fetch): typeof fetch | undefined {
  if (!key) return undefined;
  if (!baseUrl || new URL(baseUrl).protocol !== "https:") throw new Error("搜索服务认证需要 HTTPS 地址。");
  const expected = new URL("search", baseUrl.replace(/\/?$/, "/"));
  return async (input, init) => {
    const request = new Request(input, init), url = new URL(request.url);
    if (url.origin === expected.origin && url.pathname === expected.pathname) request.headers.set("Authorization", `Bearer ${key}`);
    return transport(request);
  };
}
