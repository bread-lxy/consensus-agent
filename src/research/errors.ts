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
  if (error instanceof Error && error.name === "TimeoutError") {
    return new Error(`${name}: 操作超过时间限制。缩小读取或计算范围后重试，或改用其他来源。`);
  }
  return new Error(`${name}: 操作未完成，服务连接或材料处理发生异常。可重试一次；仍然失败时改用其他来源，并说明缺失的证据。`);
}

export function httpFailure(status: number): ResearchError {
  if (status === 429) return new ResearchError("RATE_LIMITED", "服务请求过于频繁或额度已用完。", "不要立即重复调用；稍后重试或使用其他来源，必要时请管理员检查额度。");
  if (status === 401 || status === 403) return new ResearchError("ACCESS_DENIED", `服务拒绝访问（HTTP ${status}）。`, "请管理员检查服务凭据或访问权限；公开网页可换用可访问的原始来源。");
  if (status === 404) return new ResearchError("NOT_FOUND", "网址或服务接口不存在（HTTP 404）。", "核对完整网址，或重新搜索原始来源。");
  return new ResearchError("HTTP_ERROR", `服务请求失败（HTTP ${status}）。`, status >= 500 ? "服务暂时不可用，可稍后重试一次或使用其他来源。" : "核对网址和查询条件，避免重复相同的失败请求。");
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
