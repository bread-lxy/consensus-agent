import { SandboxApiException } from "@alibaba-group/opensandbox";

/** 只把可恢复、可公开的错误交给模型；上游响应可能包含凭据。 */
export class ResearchError extends Error {
  constructor(readonly code: string, reason: string, recovery: string) {
    super(`${code}: ${reason} ${recovery}`);
    this.name = "ResearchError";
  }
}

/** 清理异常需要保留，不能被“操作已取消”覆盖。 */
export class ResourceCleanupError extends ResearchError {}

export function toolFailure(name: string, error: unknown, signal?: AbortSignal): Error {
  if (error instanceof ResourceCleanupError) return new Error(`${name}: ${error.message}`);
  if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
    return new Error(`${name}: 操作已取消。等待新的指令后再调用。`);
  }
  if (error instanceof ResearchError) return new Error(`${name}: ${error.message}`);
  if (error instanceof SandboxApiException) return new Error(`${name}: ${sandboxFailure(error.statusCode).message}`);
  if (error instanceof Error && error.name === "TimeoutError") {
    return new Error(`${name}: 操作超过时间限制。缩小读取或计算范围后重试，或改用其他来源。`);
  }
  return new Error(`${name}: 操作未完成，服务连接或材料处理发生异常。可重试一次；仍然失败时改用其他来源，并说明缺失的证据。`);
}

export function httpFailure(status: number, service?: "tavily"): ResearchError {
  if (status === 402) return new ResearchError("PROVIDER_QUOTA_EXCEEDED", "研究服务额度不足（HTTP 402）。", "停止重复请求，请检查该服务账户的额度设置。");
  if (service === "tavily" && status === 432) return new ResearchError("SEARCH_QUOTA_EXCEEDED", "Tavily 套餐额度受限（HTTP 432）。", "停止重复搜索，请管理员检查套餐额度；更改查询词不能解决此问题。");
  if (service === "tavily" && status === 433) return new ResearchError("SEARCH_BUDGET_EXCEEDED", "Tavily 按量消费达到限额（HTTP 433）。", "停止重复搜索，请管理员检查消费限制。");
  if (status === 429) return new ResearchError("RATE_LIMITED", "服务请求过于频繁或额度已用完。", "不要立即重复调用；稍后重试或使用其他来源，必要时请管理员检查额度。");
  if (status === 401 || status === 403) return new ResearchError("ACCESS_DENIED", `服务拒绝访问（HTTP ${status}）。`, "请管理员检查服务凭据或访问权限；公开网页可换用可访问的原始来源。");
  if (status === 404) return new ResearchError("NOT_FOUND", "网址或服务接口不存在（HTTP 404）。", "核对完整网址，或重新搜索原始来源。");
  return new ResearchError("HTTP_ERROR", `服务请求失败（HTTP ${status}）。`, status >= 500 ? "服务暂时不可用，可稍后重试一次或使用其他来源。" : "核对网址和查询条件，避免重复相同的失败请求。");
}

export function sandboxFailure(status?: number): ResearchError {
  if (status === 401 || status === 403) return new ResearchError("SANDBOX_ACCESS_DENIED", `沙箱认证或权限失败（HTTP ${status}）。`, "请管理员检查服务密钥和访问权限，不要重复修改 Python 代码。");
  if (status === 400 || status === 422) return new ResearchError("SANDBOX_CONFIGURATION_ERROR", `沙箱拒绝请求配置（HTTP ${status}）。`, "请管理员检查镜像、资源设置及服务版本兼容性。");
  if (status === 404) return new ResearchError("SANDBOX_NOT_FOUND", "沙箱接口或实例不存在（HTTP 404）。", "请管理员检查服务地址和实例状态。");
  if (status === 429) return new ResearchError("SANDBOX_RATE_LIMITED", "沙箱请求频率或资源额度受限（HTTP 429）。", "不要立即重试；请管理员检查服务额度和可用资源。");
  return new ResearchError("SANDBOX_SERVICE_ERROR", "沙箱服务暂时不可用。", "确认资源清理状态后再重试；仍然失败时请管理员检查服务连接。");
}

/** 等待中的 DNS、SDK 调用也响应取消；实际资源由各调用方终止和释放。 */
export function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const remove = () => signal.removeEventListener("abort", abort);
    const abort = () => { remove(); reject(signal.reason); };
    signal.addEventListener("abort", abort, { once: true });
    // 即使底层操作尚未结束，取消时也立即移除监听器；继续接收其结果以处理迟到的异常。
    operation.then(value => { remove(); resolve(value); }, error => { remove(); reject(error); });
    if (signal.aborted) abort();
  });
}
