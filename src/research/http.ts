import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { assertPublicAddress, sendPinned, type Resolver, type Sender } from "../models/network.js";
import { abortable, httpFailure, ResearchError } from "./errors.js";

export interface ResearchNetwork { resolve?: Resolver; send?: Sender; serviceFetch?: typeof fetch }
export const MAX_SOURCE_BYTES = 12 * 1024 * 1024;

export function publicUrl(value: string): URL {
  let url: URL;
  try { url = new URL(value); } catch {
    throw new ResearchError("INVALID_URL", "无法解析来源网址。", "请传入完整的 http:// 或 https:// 网址。");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || (url.port && !["80", "443"].includes(url.port))) {
    throw new ResearchError("UNSAFE_URL", "来源仅支持无凭据的公网 HTTP(S) 网址和标准端口。", "请使用公开的原始资料网址。");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
    throw new ResearchError("PRIVATE_ADDRESS", "不能读取本机或内部网络。", "请提供公开来源网址。");
  }
  if (isIP(host)) checkAddress(host);
  url.hash = "";
  return url;
}

function checkAddress(address: string): void {
  try { assertPublicAddress(address); } catch {
    throw new ResearchError("PRIVATE_ADDRESS", "来源地址解析为内部或保留网络。", "请提供公网原始来源；如果公开域名也报此错，请管理员检查 DNS 或代理的地址映射配置。");
  }
}

export async function readBytes(response: Response, signal: AbortSignal, maximum: number): Promise<Uint8Array> {
  if (Number(response.headers.get("content-length")) > maximum) {
    await response.body?.cancel();
    throw new ResearchError("RESPONSE_TOO_LARGE", "内容超过单次读取大小限制。", "选择较小的文件或分拆数据范围后再读取。");
  }
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const part = await abortable(reader.read(), signal);
      if (part.done) break;
      size += part.value.length;
      if (size > maximum) throw new ResearchError("RESPONSE_TOO_LARGE", "内容超过单次读取大小限制。", "选择较小的文件或分拆数据范围后再读取。");
      chunks.push(part.value);
    }
    return new Uint8Array(Buffer.concat(chunks, size));
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function validatePublicSource(value: string, network: ResearchNetwork = {}, signal?: AbortSignal) {
  const url = publicUrl(value), host = url.hostname.replace(/^\[|\]$/g, "");
  const deadline = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(10_000)]);
  const addresses = isIP(host) ? [{ address: host }] : await abortable((network.resolve ?? (hostname => lookup(hostname, { all: true, verbatim: true })))(host), deadline);
  deadline.throwIfAborted();
  if (!addresses.length) throw new ResearchError("DNS_FAILED", "无法解析来源域名。", "检查网址或更换来源后重试。");
  addresses.forEach(address => checkAddress(address.address));
  return url;
}

export function createSourceReader(network: ResearchNetwork = {}, maximum = MAX_SOURCE_BYTES, secUserAgent?: string) {
  const resolve = network.resolve ?? (async hostname => lookup(hostname, { all: true, verbatim: true }));
  const send = network.send ?? sendPinned;
  return async (value: string, signal?: AbortSignal) => {
    const deadline = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(45_000)]);
    try {
      let url = publicUrl(value);
      for (let redirects = 0; redirects <= 5; redirects++) {
        deadline.throwIfAborted();
        const host = url.hostname.replace(/^\[|\]$/g, "");
        const addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await abortable(resolve(host), deadline);
        deadline.throwIfAborted();
        if (!addresses.length) throw new ResearchError("DNS_FAILED", "无法解析来源域名。", "检查网址或更换来源后重试。");
        addresses.forEach(address => checkAddress(address.address));
        // 每次跳转都重新检查 DNS，并让连接使用检查过的地址，避免域名解析变化绕过保护。
        const response = await send(new Request(url, {
          signal: deadline, redirect: "manual", credentials: "omit",
          headers: { "user-agent": secUserAgent && (host === "sec.gov" || host.endsWith(".sec.gov")) ? secUserAgent : "ConsensusAgent/0.1 (public research)", accept: "text/html,application/pdf,text/plain,text/csv,application/json" },
        }), addresses);
        if (response.status >= 300 && response.status < 400) {
          await response.body?.cancel();
          const location = response.headers.get("location");
          if (!location) throw new ResearchError("INVALID_REDIRECT", "来源返回了没有目标地址的重定向。", "搜索并提供最终资料网址。");
          url = publicUrl(new URL(location, url).href);
          continue;
        }
        if (!response.ok) { await response.body?.cancel(); throw httpFailure(response.status); }
        const bytes = await readBytes(response, deadline, maximum);
        deadline.throwIfAborted();
        return { url: url.href, bytes, contentType: response.headers.get("content-type") ?? "application/octet-stream", retrievedAt: new Date().toISOString() };
      }
      throw new ResearchError("TOO_MANY_REDIRECTS", "来源连续跳转超过 5 次。", "请搜索并提供最终资料网址。");
    } catch (error) {
      if (deadline.aborted) throw deadline.reason;
      throw error;
    }
  };
}

/** 服务端指定的固定服务入口允许内部部署；绝不接受模型给出的服务地址。 */
export async function serviceJson(url: URL, init: RequestInit, signal: AbortSignal | undefined, network: ResearchNetwork = {}, service?: "tavily", maximum = 2 * 1024 * 1024): Promise<unknown> {
  const deadline = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(30_000)]);
  deadline.throwIfAborted();
  const response = await (network.serviceFetch ?? fetch)(url, { ...init, redirect: "error", signal: deadline });
  if (!response.ok) { await response.body?.cancel(); throw httpFailure(response.status, service); }
  const bytes = await readBytes(response, deadline, maximum);
  deadline.throwIfAborted();
  try { return JSON.parse(new TextDecoder().decode(bytes)); } catch {
    throw new ResearchError("INVALID_RESPONSE", "服务返回了无法读取的 JSON。", "请管理员核对接口地址；SearXNG 需要启用 JSON 输出。");
  }
}
