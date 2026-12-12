import { ZodError } from "zod";
import { ModelError } from "../models/errors.js";
import { SessionError } from "../sessions/types.js";
import { ResearchError } from "../research/errors.js";
import type { ApiErrorBody } from "@consensus/web-contracts";

export class WebError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) { super(message); }
}
export function publicError(error: unknown, requestId: string): { status: number; body: ApiErrorBody } {
  const http = error as { statusCode?: number; code?: string } | undefined;
  if (http?.statusCode && [400, 413, 415, 429].includes(http.statusCode)) {
    const messages: Record<number, string> = { 400: "请求格式无效。", 413: "请求内容超过接口容量。", 415: "请求必须使用 JSON 格式。", 429: "请求过于频繁，请稍后重试。" };
    return { status: http.statusCode, body: { code: http.statusCode === 429 ? "WEB_RATE_LIMITED" : "INVALID_REQUEST", message: messages[http.statusCode]!, requestId } };
  }
  if (error instanceof WebError) return { status: error.status, body: { code: error.code, message: error.message, requestId } };
  if (error instanceof ZodError) return { status: 400, body: { code: "INVALID_REQUEST", message: "请求字段、类型或取值无效。", requestId } };
  if (error instanceof ModelError || error instanceof SessionError || error instanceof ResearchError) {
    const code = error.code;
    const status = /NOT_FOUND/.test(code) ? 404 : /BUSY|CONFLICT|BINDING_CHANGED|NOT_PENDING|NO_INTERRUPTED/.test(code) ? 409
      : /CAPACITY|QUOTA|BUDGET|RATE_LIMIT|TRIAL_.*LIMIT/.test(code) ? 429 : /DATABASE|UNAVAILABLE|FAILED|LEASE/.test(code) ? 503 : 400;
    return { status, body: { code, message: error.message, requestId } };
  }
  return { status: 503, body: { code: "WEB_SERVICE_ERROR", message: "服务暂时无法完成请求，请稍后重试。", requestId } };
}
