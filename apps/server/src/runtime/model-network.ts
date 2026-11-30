import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { PassThrough, Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { HttpsProxyAgent } from "https-proxy-agent";
import {
  type Address,
  proxyUrlFromEnvironment,
  resolvePublicTarget,
  validateSourceUrl,
} from "../sources/http.js";

export type BeforeModelRequest = () => Promise<void>;
export type ModelFetch = typeof globalThis.fetch;

const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

/** This validation also runs on configuration input, before any credentials are sent. */
export function validateModelUrl(value: string): URL {
  const url = validateSourceUrl(value);
  if (url.protocol !== "https:")
    throw Object.assign(new Error("模型服务必须使用 HTTPS 地址"), {
      code: "MODEL_UNSAFE_URL",
    });
  if (new URL(value).hash)
    throw Object.assign(new Error("模型服务地址不能包含页面片段"), {
      code: "MODEL_INVALID_URL",
    });
  return url;
}

/**
 * Resolve once, verify every DNS answer, then connect to the verified IP.
 * The original host is retained for Host and TLS certificate verification.
 * Redirects are rejected so model credentials can never follow a Location header.
 */
export function createModelFetch(
  options: { beforeRequest?: BeforeModelRequest } = {},
): ModelFetch {
  return async (input, init) => {
    const request = new Request(input, init);
    const url = validateModelUrl(request.url);
    request.signal.throwIfAborted();
    const target = await resolvePublicTarget(url, undefined, request.signal);
    request.signal.throwIfAborted();
    const address = (target.addresses.find((item) => item.family === 4) ??
      target.addresses[0])!;
    const body = request.body
      ? Buffer.from(await request.arrayBuffer())
      : undefined;
    await options.beforeRequest?.();
    request.signal.throwIfAborted();
    return sendRequest(request, target.url, address, body);
  };
}

function sendRequest(
  request: Request,
  url: URL,
  address: Address,
  body?: Buffer,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const target = new URL(url);
    target.hostname =
      address.family === 6 ? `[${address.address}]` : address.address;
    const proxy = proxyUrlFromEnvironment();
    const agent = proxy ? new HttpsProxyAgent(proxy) : undefined;
    const headers = Object.fromEntries(request.headers.entries());
    // Do not accept caller-supplied connection routing headers.
    delete headers["content-length"];
    delete headers["transfer-encoding"];
    delete headers.connection;
    headers.host = url.host;
    headers["accept-encoding"] = "identity";
    if (body) headers["content-length"] = String(body.byteLength);
    const req = httpsRequest(
      target,
      {
        method: request.method,
        headers,
        signal: request.signal,
        agent: agent ?? false,
        ...(!isIP(hostname) ? { servername: hostname } : {}),
      },
      (response) => {
        response.once("close", () => agent?.destroy());
        const status = response.statusCode ?? 502;
        if (status >= 300 && status < 400) {
          response.destroy();
          reject(
            Object.assign(
              new Error("模型服务返回重定向，请填写最终 API 地址"),
              {
                code: "MODEL_REDIRECT",
              },
            ),
          );
          return;
        }
        const responseHeaders = new Headers();
        for (const [name, value] of Object.entries(response.headers)) {
          if (value !== undefined)
            responseHeaders.set(
              name,
              Array.isArray(value) ? value.join(", ") : value,
            );
        }
        const encoding = responseHeaders.get("content-encoding")?.toLowerCase();
        const decoder =
          encoding === "gzip"
            ? createGunzip()
            : encoding === "br"
              ? createBrotliDecompress()
              : encoding === "deflate"
                ? createInflate()
                : new PassThrough();
        if (
          encoding &&
          !["gzip", "br", "deflate", "identity"].includes(encoding)
        ) {
          response.destroy();
          reject(new Error("模型服务使用了不支持的压缩格式"));
          return;
        }
        responseHeaders.delete("content-encoding");
        responseHeaders.delete("content-length");
        let bytes = 0;
        const bounded = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            bytes += chunk.byteLength;
            callback(
              bytes > MAX_RESPONSE_BYTES
                ? Object.assign(new Error("模型响应超过大小限制"), {
                    code: "MODEL_RESPONSE_TOO_LARGE",
                  })
                : null,
              chunk,
            );
          },
        });
        // Keep pipeline rejection observed while forwarding its error to the web stream.
        void pipeline(response, decoder, bounded).catch((error: unknown) => {
          bounded.destroy(
            error instanceof Error ? error : new Error(String(error)),
          );
        });
        const stream = Readable.toWeb(bounded) as ReadableStream<Uint8Array>;
        resolve(
          new Response([204, 205, 304].includes(status) ? null : stream, {
            status,
            statusText: response.statusMessage,
            headers: responseHeaders,
          }),
        );
      },
    );
    req.once("error", (error) => {
      agent?.destroy();
      reject(error);
    });
    req.end(body);
  });
}
