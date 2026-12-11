import { lookup } from "node:dns/promises";
import { randomUUID } from "node:crypto";
import { isIP, type LookupFunction } from "node:net";
import { Agent, fetch as fetchHttp } from "undici";
import ipaddr from "ipaddr.js";
import { ModelError } from "./errors.js";

const MAX_BYTES = 16 * 1024 * 1024;
export type Address = { address: string; family: number };
export type Resolver = (hostname: string) => Promise<Address[]>;
export type Sender = (request: Request, addresses: Address[]) => Promise<Response>;
export type ModelFetch = typeof globalThis.fetch;
export interface ModelHttpEvent {
  requestId: string; type: "response" | "error"; durationMs: number;
  status?: number; headers?: Record<string, string>; errorCode?: string;
}

export function assertPublicAddress(value: string): void {
  try {
    if (ipaddr.process(value).range() !== "unicast") throw new Error();
  } catch {
    throw new ModelError("MODEL_UNSAFE_ADDRESS", "模型服务必须使用公网地址。");
  }
}
export function validateModelUrl(value: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new ModelError("MODEL_INVALID_URL", "模型服务地址无效。"); }
  if (url.protocol !== "https:" || url.username || url.password || url.hash) {
    throw new ModelError("MODEL_UNSAFE_URL", "模型服务必须使用无用户名、密码和片段的 HTTPS 地址。");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(hostname)) assertPublicAddress(hostname);
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local")) {
    throw new ModelError("MODEL_UNSAFE_ADDRESS", "模型服务必须使用公网地址。");
  }
  return url;
}

/** Uses already validated DNS addresses; TLS still authenticates the original hostname. */
export async function sendPinned(request: Request, addresses: Address[]): Promise<Response> {
  const pinnedLookup: LookupFunction = (_hostname, options, callback) => {
    const available = addresses.filter(a => !options.family || a.family === options.family);
    const address = available[0];
    if (!address) return callback(new Error("No matching address"), "", 4);
    if (options.all) callback(null, available);
    else callback(null, address.address, address.family);
  };
  const dispatcher = new Agent({ connect: { lookup: pinnedLookup }, headersTimeout: 300_000, bodyTimeout: 300_000 });
  try {
    const body = request.method === "GET" || request.method === "HEAD" ? undefined : new Uint8Array(await request.arrayBuffer());
    if (body && body.byteLength > MAX_BYTES) throw new ModelError("MODEL_REQUEST_TOO_LARGE", "模型请求超过大小限制。");
    const headers = new Headers(request.headers);
    for (const name of ["host", "connection", "content-length", "transfer-encoding", "proxy-authorization"]) headers.delete(name);
    const response = await fetchHttp(request.url, {
      method: request.method, headers: Object.fromEntries(headers), body,
      signal: request.signal, redirect: "manual", dispatcher,
    });
    // close() waits for the response body; do not await it before consuming that body.
    void dispatcher.close().catch(() => {});
    return new Response(response.body as ReadableStream<Uint8Array> | null, {
      status: response.status, statusText: response.statusText,
      headers: Object.fromEntries(response.headers),
    });
  } catch {
    await dispatcher.destroy().catch(() => {});
    throw new ModelError("MODEL_NETWORK_ERROR", "模型服务连接失败或超时。");
  }
}

/** Resolver/sender injection is for trusted application tests, never user configuration. */
export function createGuardedFetch(options: {
  beforeRequest?: (signal: AbortSignal) => Promise<void>;
  observe?: (event: ModelHttpEvent) => void;
  secrets?: readonly string[];
  resolve?: Resolver;
  send?: Sender;
} = {}): ModelFetch {
  const resolve = options.resolve ?? (async hostname => lookup(hostname, { all: true, verbatim: true }));
  const send = options.send ?? sendPinned;
  return async (input, init) => {
    const requestId = randomUUID(), started = performance.now();
    const observe = (event: Omit<ModelHttpEvent, "requestId" | "durationMs">) => {
      try { options.observe?.({ ...event, requestId, durationMs: Math.round(performance.now() - started) }); } catch { /* 观测故障不影响请求。 */ }
    };
    try {
      const incoming = new Request(input, init);
      const url = validateModelUrl(incoming.url);
      const signal = AbortSignal.any([incoming.signal, AbortSignal.timeout(300_000)]);
      signal.throwIfAborted();
      const hostname = url.hostname.replace(/^\[|\]$/g, "");
      const addresses = isIP(hostname)
        ? [{ address: hostname, family: isIP(hostname) }]
        : await resolve(hostname);
      if (!addresses.length) throw new ModelError("MODEL_DNS_FAILED", "模型服务域名无法解析。");
      addresses.forEach(a => assertPublicAddress(a.address));
      signal.throwIfAborted();
      await options.beforeRequest?.(signal);
      signal.throwIfAborted();
      const response = await send(new Request(incoming, { signal, redirect: "manual" }), addresses);
      const observedHeaders: Record<string, string> = {};
      for (const name of ["retry-after", "x-request-id", "request-id", "x-ratelimit-remaining-requests", "x-ratelimit-reset-requests"]) {
        let value = response.headers.get(name);
        if (value) {
          // 先清除凭据，再限制长度，避免只留下较长密钥的一部分。
          for (const secret of options.secrets ?? []) if (secret) value = value.replaceAll(secret, "[redacted]");
          observedHeaders[name] = value.slice(0, 200);
        }
      }
      observe({ type: "response", status: response.status, headers: observedHeaders });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw new ModelError("MODEL_REDIRECT", "模型服务返回重定向，请填写最终 API 地址。");
      }
      if (!response.ok) {
        // Provider error bodies can echo request credentials. Keep status for SDK retry handling.
        await response.body?.cancel();
        const headers = new Headers({ "content-type": "application/json" });
        const retryAfter = response.headers.get("retry-after");
        if (retryAfter) headers.set("retry-after", retryAfter);
        return Response.json({ error: { message: "模型服务请求失败（HTTP " + response.status + "）。" } },
          { status: response.status, headers });
      }
      let bytes = 0;
      const body = response.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          bytes += chunk.byteLength;
          if (bytes > MAX_BYTES) {
            controller.error(new ModelError("MODEL_RESPONSE_TOO_LARGE", "模型响应超过大小限制。"));
          } else controller.enqueue(chunk);
        },
      }));
      return new Response(body ?? null, { status: response.status, statusText: response.statusText, headers: response.headers });
    } catch (error) {
      observe({ type: "error", errorCode: error instanceof ModelError ? error.code : "MODEL_NETWORK_ERROR" });
      if (error instanceof ModelError) throw error;
      throw new ModelError("MODEL_NETWORK_ERROR", "模型服务连接失败或超时。");
    }
  };
}

/** Only inference uses fullUrl rewriting. Discovery receives its own URL. */
export function createInferenceFetch(
  baseUrl: string, fullUrl: boolean, transport: ModelFetch,
  trialModel?: string,
): ModelFetch {
  const endpoint = validateModelUrl(baseUrl);
  return async (input, init) => {
    const request = new Request(input, init);
    const requested = validateModelUrl(request.url);
    if (requested.origin !== endpoint.origin || request.method !== "POST") {
      throw new ModelError("MODEL_ENDPOINT_MISMATCH", "模型请求地址与所选连接不一致。");
    }
    let body = await request.text();
    if (trialModel) {
      let payload: Record<string, unknown>;
      try { payload = JSON.parse(body) as Record<string, unknown>; } catch {
        throw new ModelError("MODEL_PAYLOAD_INVALID", "模型请求格式无效。");
      }
      payload.model = trialModel;
      delete payload.models;
      delete payload.route;
      delete payload.service_tier;
      payload.plugins = [];
      payload.provider = {
        allow_fallbacks: false,
        max_price: { prompt: 0, completion: 0, request: 0 },
      };
      body = JSON.stringify(payload);
    }
    return transport(fullUrl ? endpoint : requested, {
      method: "POST", body, headers: request.headers, signal: request.signal,
    });
  };
}
