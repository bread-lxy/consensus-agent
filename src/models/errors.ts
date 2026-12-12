export class ModelError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "ModelError";
  }
}

export function invalid(message = "模型配置无效。"): never {
  throw new ModelError("MODEL_CONFIG_INVALID", message);
}
