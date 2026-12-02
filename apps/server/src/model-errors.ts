export class ModelAccessError extends Error {
  constructor(
    message: string,
    readonly code = "MODEL_UNAVAILABLE",
    readonly statusCode = 422,
    readonly resetAt?: string,
  ) {
    super(message);
    this.name = "ModelAccessError";
  }
}

/** SDK retries may wrap the original transport error. Preserve its recovery time. */
export function modelAccessError(error: unknown): ModelAccessError | undefined {
  if (error instanceof ModelAccessError) return error;
  if (!error || typeof error !== "object") return undefined;
  const item = error as {
    cause?: unknown;
    lastError?: unknown;
    errors?: unknown[];
  };
  return (
    modelAccessError(item.cause) ??
    modelAccessError(item.lastError) ??
    item.errors?.map(modelAccessError).find(Boolean)
  );
}

/** Persist only diagnostic fields; SDK exceptions may also contain the full request. */
export function modelErrorDetails(error: unknown, secret?: string) {
  const object = (value: unknown): Record<string, unknown> =>
    value && typeof value === "object"
      ? (value as Record<string, unknown>)
      : {};
  let item = object(error);
  for (let depth = 0; depth < 5; depth++) {
    if (typeof item.statusCode === "number" || item.responseBody !== undefined)
      break;
    const nested = item.lastError ?? item.cause;
    if (!nested || nested === item) break;
    item = object(nested);
  }
  const safeText = (value: unknown, max = 1000) => {
    if (typeof value !== "string" && typeof value !== "number")
      return undefined;
    const text = String(value);
    return (secret ? text.replaceAll(secret, "[REDACTED]") : text).slice(
      0,
      max,
    );
  };
  let body = object(item.data);
  if (typeof item.responseBody === "string") {
    try {
      body = object(JSON.parse(item.responseBody));
    } catch {
      /* Non-JSON bodies are not retained. */
    }
  }
  const responseError = object(body.error ?? body);
  const headers = object(item.responseHeaders);
  const header = (name: string) =>
    Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
  const statusCode =
    typeof item.statusCode === "number" &&
    Number.isInteger(item.statusCode) &&
    item.statusCode >= 100 &&
    item.statusCode <= 599
      ? item.statusCode
      : undefined;
  return {
    message:
      safeText(
        responseError.message ?? item.message ?? object(error).message,
      ) ?? "模型请求失败",
    ...(statusCode === undefined ? {} : { statusCode }),
    ...(typeof item.isRetryable === "boolean"
      ? { retryable: item.isRetryable }
      : {}),
    ...(safeText(
      header("x-request-id") ??
        header("request-id") ??
        header("openai-request-id"),
      160,
    )
      ? {
          requestId: safeText(
            header("x-request-id") ??
              header("request-id") ??
              header("openai-request-id"),
            160,
          ),
        }
      : {}),
    ...(safeText(responseError.code, 160)
      ? { providerCode: safeText(responseError.code, 160) }
      : {}),
    ...(safeText(responseError.type, 160)
      ? { providerType: safeText(responseError.type, 160) }
      : {}),
  };
}
