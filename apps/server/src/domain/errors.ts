export class DomainError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly details: Record<string, unknown>;
  constructor(
    code: string,
    message: string,
    details: Record<string, unknown> = {},
    statusCode = 422,
  ) {
    super(message);
    this.name = "DomainError";
    this.code = code;
    this.details = details;
    this.statusCode = statusCode;
  }
}
