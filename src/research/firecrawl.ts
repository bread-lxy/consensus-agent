import { z } from "zod";
import { ResearchError, httpFailure } from "./errors.js";
import { serviceJson, validatePublicSource, type ResearchNetwork } from "./http.js";
import type { ParsedSource } from "./parse.js";

const ResponseSchema = z.object({ success: z.literal(true), data: z.object({ markdown: z.string().min(1), rawHtml: z.string().optional(),
  metadata: z.object({ title: z.string().optional(), sourceURL: z.string().optional(), statusCode: z.number().int().optional() }).passthrough().optional() }) });

/** 复用旧网页读取适配器的官方入口；密钥只在服务请求头中出现。 */
export function createRenderedReader(apiKey: string, network: ResearchNetwork = {}, maximum = 12 * 1024 * 1024) {
  return async (value: string, signal?: AbortSignal) => {
    const url = await validatePublicSource(value, network, signal);
    const response = await serviceJson(new URL("https://api.firecrawl.dev/v2/scrape"), {
      method: "POST", headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ url: url.href, formats: ["markdown", "rawHtml"], onlyMainContent: true, timeout: 25000, maxAge: 0 }),
    // JSON 同时携带 HTML、Markdown 以及转义字符；分别校验实际文件和正文容量。
    }, signal, network, undefined, maximum * 3 + 64 * 1024);
    const parsed = ResponseSchema.safeParse(response);
    if (!parsed.success || !parsed.data.data.markdown.trim()) throw new ResearchError("RENDER_RESPONSE_INVALID", "动态网页服务未返回有效正文。", "选择发布方可下载的文字版本或其他来源。");
    const data = parsed.data.data, metadata = data.metadata;
    if (metadata?.statusCode && (metadata.statusCode < 200 || metadata.statusCode >= 300) && metadata.statusCode !== 304) throw httpFailure(metadata.statusCode);
    const clean = (text: string) => text.replaceAll(apiKey, "[REDACTED]");
    if (metadata?.sourceURL?.includes(apiKey)) throw new ResearchError("RENDER_RESPONSE_INVALID", "动态网页服务返回了无效网址。", "请使用其他来源。");
    const finalUrl = await validatePublicSource(metadata?.sourceURL || url.href, network, signal);
    const bytes = new TextEncoder().encode(clean(data.rawHtml || data.markdown));
    if (bytes.byteLength > maximum || Buffer.byteLength(data.markdown, "utf8") > maximum) throw new ResearchError("RESPONSE_TOO_LARGE", "动态网页超过材料容量限制。", "选择较小的文件或其他来源。");
    const mediaType = data.rawHtml ? "text/html" : "text/markdown";
    const document: ParsedSource = { title: clean(metadata?.title || finalUrl.hostname).slice(0, 300), text: clean(data.markdown), mediaType,
      method: "firecrawl", warnings: ["正文由 Firecrawl 渲染提取；保存文件为服务返回的网页表示。发布时间仍需核查原文。"] };
    return { source: { url: finalUrl.href, bytes, contentType: mediaType, retrievedAt: new Date().toISOString() }, parsed: document };
  };
}
