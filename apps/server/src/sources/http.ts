import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { PassThrough, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { HttpsProxyAgent } from "https-proxy-agent";
import ipaddr from "ipaddr.js";
import { z } from "zod";

export class SourceError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "SourceError";
  }
}
export type Address = { address: string; family: number };
export type Lookup = (hostname: string) => Promise<Address[]>;
const resolveAddresses: Lookup = (hostname) =>
  dnsLookup(hostname, { all: true, verbatim: true });
const FORBIDDEN_NAMES =
  /(^|\.)localhost$|(^|\.)local$|(^|\.)internal$|(^|\.)home\.arpa$|(^|\.)localdomain$/i;

export function isPublicAddress(address: string): boolean {
  if (address.includes("%") || !ipaddr.isValid(address)) return false;
  let parsed = ipaddr.parse(address);
  if (parsed.kind() === "ipv6" && (parsed as ipaddr.IPv6).isIPv4MappedAddress())
    parsed = (parsed as ipaddr.IPv6).toIPv4Address();
  return parsed.range() === "unicast";
}

export function validateSourceUrl(input: string): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new SourceError("请输入完整的公开网页地址", "INVALID_URL");
  }
  if (!["https:", "http:"].includes(url.protocol))
    throw new SourceError("仅支持 HTTP 和 HTTPS 公开来源", "UNSAFE_URL");
  if (url.username || url.password)
    throw new SourceError("来源地址不能包含账号密码", "UNSAFE_URL");
  if (url.port && !["80", "443"].includes(url.port))
    throw new SourceError("来源地址必须使用公开网页标准端口", "UNSAFE_PORT");
  const hostname = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (
    !hostname ||
    FORBIDDEN_NAMES.test(hostname) ||
    (!hostname.includes(".") && !isIP(hostname))
  ) {
    throw new SourceError("禁止读取本机或内部域名", "UNSAFE_HOST");
  }
  if (isIP(hostname) && !isPublicAddress(hostname))
    throw new SourceError("禁止读取本机、内网或保留地址", "UNSAFE_ADDRESS");
  url.hash = "";
  return url;
}

/** Check every resolved address, then connect to a checked address without a second DNS lookup. */
export async function resolvePublicTarget(
  input: string | URL,
  lookup?: Lookup,
  signal?: AbortSignal,
): Promise<{ url: URL; addresses: Address[] }> {
  const url = validateSourceUrl(String(input));
  const hostname = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const addresses = isIP(hostname)
    ? [{ address: hostname, family: isIP(hostname) }]
    : await (lookup ? lookup(hostname) : publicAddresses(hostname, signal));
  if (
    !addresses.length ||
    addresses.some((entry) => !isPublicAddress(entry.address))
  ) {
    throw new SourceError(
      "域名解析到了非公开地址，已拒绝读取",
      "UNSAFE_ADDRESS",
    );
  }
  return { url, addresses };
}

export interface DownloadResult {
  url: string;
  bytes: Buffer;
  contentType: string;
  headers: Record<string, string | undefined>;
  redirectChain: string[];
}
export interface DownloadOptions {
  signal: AbortSignal;
  maxBytes: number;
  maxRedirects?: number;
}

export async function downloadPublicSource(
  input: string,
  options: DownloadOptions,
): Promise<DownloadResult> {
  let next = input;
  const redirectChain: string[] = [];
  const maxRedirects = options.maxRedirects ?? 5;
  for (let redirects = 0; redirects <= maxRedirects; redirects += 1) {
    options.signal.throwIfAborted();
    const target = await abortable(
      resolvePublicTarget(next, undefined, options.signal),
      options.signal,
    );
    const response = await open(
      target.url,
      (target.addresses.find((address) => address.family === 4) ??
        target.addresses[0])!,
      options.signal,
    );
    const status = response.statusCode ?? 0;
    if ([301, 302, 303, 307, 308].includes(status)) {
      const location = response.headers.location;
      response.destroy();
      if (!location)
        throw new SourceError("来源重定向缺少目标地址", "INVALID_REDIRECT");
      if (redirects === maxRedirects)
        throw new SourceError("来源重定向次数过多", "TOO_MANY_REDIRECTS");
      redirectChain.push(target.url.href);
      next = new URL(location, target.url).href;
      continue;
    }
    if (status < 200 || status >= 300) {
      response.destroy();
      throw new SourceError("来源服务器返回 HTTP " + status, "HTTP_ERROR", {
        status,
        url: target.url.href,
      });
    }
    const contentType = String(
      response.headers["content-type"] ?? "",
    ).toLowerCase();
    const type = contentType.split(";")[0]?.trim();
    if (
      !type ||
      (![
        "text/html",
        "application/xhtml+xml",
        "text/plain",
        "application/pdf",
        "application/json",
        "text/json",
        "text/csv",
        "application/csv",
      ].includes(type) &&
        !/^application\/[a-z0-9.+-]+\+json$/.test(type))
    ) {
      response.destroy();
      throw new SourceError(
        "来源格式不受支持，仅接受网页、文本、PDF、JSON 或 CSV",
        "UNSUPPORTED_TYPE",
        { contentType },
      );
    }
    const contentLength = Number(response.headers["content-length"] ?? 0);
    if (contentLength > options.maxBytes) {
      response.destroy();
      throw new SourceError("来源文件超过大小限制", "SOURCE_TOO_LARGE");
    }
    const bytes = await readBody(response, options);
    return {
      url: target.url.href,
      bytes,
      contentType,
      redirectChain,
      headers: {
        etag: stringHeader(response.headers.etag),
        lastModified: stringHeader(response.headers["last-modified"]),
        contentLanguage: stringHeader(response.headers["content-language"]),
      },
    };
  }
  throw new SourceError("来源重定向次数过多", "TOO_MANY_REDIRECTS");
}

function stringHeader(
  value: string | string[] | undefined,
): string | undefined {
  return Array.isArray(value) ? value.join(", ") : value;
}

function open(
  url: URL,
  address: Address,
  signal: AbortSignal,
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const request = url.protocol === "https:" ? httpsRequest : httpRequest;
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const target = new URL(url);
    target.hostname =
      address.family === 6 ? "[" + address.address + "]" : address.address;
    const proxy = proxyUrlFromEnvironment();
    const agent = proxy ? new HttpsProxyAgent(proxy) : undefined;
    // The proxy CONNECT target is the checked IP. Host and TLS SNI retain the original hostname.
    const req = request(
      target,
      {
        method: "GET",
        signal,
        agent: agent ?? false,
        ...(url.protocol === "https:" && !isIP(hostname)
          ? { servername: hostname }
          : {}),
        headers: {
          host: url.host,
          "user-agent": "ConsensusResearchAgent/0.1 (+public-source-research)",
          accept:
            "text/html,application/xhtml+xml,application/pdf,application/json,text/csv,text/plain;q=0.9",
          "accept-encoding": "identity",
        },
      },
      (response) => {
        response.once("close", () => agent?.destroy());
        resolve(response);
      },
    );
    req.once("error", (error) => {
      agent?.destroy();
      reject(error);
    });
    req.end();
  });
}

async function readBody(
  response: IncomingMessage,
  options: DownloadOptions,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let compressed = 0;
  let decoded = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      compressed += chunk.length;
      callback(
        compressed > options.maxBytes
          ? new SourceError("来源文件超过大小限制", "SOURCE_TOO_LARGE")
          : null,
        chunk,
      );
    },
  });
  const encoding = String(
    response.headers["content-encoding"] ?? "identity",
  ).toLowerCase();
  const decompressor =
    encoding === "gzip"
      ? createGunzip()
      : encoding === "br"
        ? createBrotliDecompress()
        : encoding === "deflate"
          ? createInflate()
          : encoding === "identity"
            ? new PassThrough()
            : undefined;
  if (!decompressor) {
    response.destroy();
    throw new SourceError("来源使用不受支持的压缩格式", "UNSUPPORTED_ENCODING");
  }
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      decoded += chunk.length;
      if (decoded > options.maxBytes)
        callback(
          new SourceError("解压后的来源文件超过大小限制", "SOURCE_TOO_LARGE"),
        );
      else {
        chunks.push(Buffer.from(chunk));
        callback();
      }
    },
  });
  await pipeline(response, counter, decompressor, sink, {
    signal: options.signal,
  });
  return Buffer.concat(chunks);
}

async function abortable<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = () =>
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", abort, { once: true });
    promise
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort))
      .catch(() => undefined);
  });
}

/** Proxy endpoints come only from the server environment, never from a research URL or model input. */
export function proxyUrlFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): URL | undefined {
  const value =
    env.HTTPS_PROXY ??
    env.https_proxy ??
    env.ALL_PROXY ??
    env.all_proxy ??
    env.HTTP_PROXY ??
    env.http_proxy;
  if (!value) return undefined;
  let proxy: URL;
  try {
    proxy = new URL(value);
  } catch {
    throw new SourceError("服务器出站代理配置无效", "INVALID_PROXY");
  }
  if (!["http:", "https:"].includes(proxy.protocol))
    throw new SourceError("服务器代理必须使用 HTTP CONNECT", "INVALID_PROXY");
  return proxy;
}

const dnsMessageSchema = z.object({
  Status: z.number().int(),
  Answer: z
    .array(
      z.object({
        type: z.number().int(),
        data: z.string(),
        name: z.string().optional(),
      }),
    )
    .optional(),
});
export function parsePublicDnsAnswers(
  message: unknown,
  family: 4 | 6,
): Address[] {
  const parsed = dnsMessageSchema.safeParse(message);
  if (!parsed.success || parsed.data.Status !== 0)
    throw new SourceError("公共 DNS 无法解析来源域名", "DNS_FAILED");
  const type = family === 4 ? 1 : 28;
  const answers = (parsed.data.Answer ?? [])
    .filter((answer) => answer.type === type)
    .map((answer) => ({ address: answer.data, family }));
  if (
    answers.some(
      (answer) =>
        isIP(answer.address) !== family || !isPublicAddress(answer.address),
    )
  ) {
    throw new SourceError(
      "公共 DNS 返回了非公开地址，已拒绝读取",
      "UNSAFE_ADDRESS",
    );
  }
  return answers;
}

async function publicAddresses(
  hostname: string,
  signal?: AbortSignal,
): Promise<Address[]> {
  const proxy = proxyUrlFromEnvironment();
  if (!proxy) return resolveAddresses(hostname);
  // A fixed, public DNS-over-HTTPS endpoint avoids trusting synthetic/private addresses from a local proxy DNS.
  const answers = await Promise.all(
    ([4, 6] as const).map((family) =>
      dnsOverHttps(hostname, family, proxy, signal),
    ),
  );
  return answers.flat();
}

async function dnsOverHttps(
  hostname: string,
  family: 4 | 6,
  proxy: URL,
  signal?: AbortSignal,
): Promise<Address[]> {
  const deadline = AbortSignal.timeout(10_000);
  const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const agent = new HttpsProxyAgent(proxy);
  const url = new URL("https://1.1.1.1/dns-query");
  url.searchParams.set("name", hostname);
  url.searchParams.set("type", family === 4 ? "A" : "AAAA");
  try {
    const bytes = await new Promise<Buffer>((resolve, reject) => {
      const req = httpsRequest(
        url,
        {
          agent,
          signal: requestSignal,
          servername: "cloudflare-dns.com",
          headers: {
            host: "cloudflare-dns.com",
            accept: "application/dns-json",
            "accept-encoding": "identity",
          },
        },
        (response) => {
          if (response.statusCode !== 200) {
            response.destroy();
            reject(new SourceError("公共 DNS 服务不可用", "DNS_FAILED"));
            return;
          }
          const chunks: Buffer[] = [];
          let count = 0;
          response.on("data", (chunk: Buffer) => {
            count += chunk.length;
            if (count > 64 * 1024)
              response.destroy(
                new SourceError("公共 DNS 响应超过限制", "DNS_FAILED"),
              );
            else chunks.push(chunk);
          });
          response.once("error", reject);
          response.once("end", () => resolve(Buffer.concat(chunks)));
        },
      );
      req.once("error", reject);
      req.end();
    });
    let message: unknown;
    try {
      message = JSON.parse(bytes.toString("utf8"));
    } catch {
      throw new SourceError("公共 DNS 返回了无效数据", "DNS_FAILED");
    }
    return parsePublicDnsAnswers(message, family);
  } finally {
    agent.destroy();
  }
}
