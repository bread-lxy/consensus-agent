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
