import { z } from "zod";
import type { ResearchConfig } from "./config.js";
import { publicUrl, serviceJson, type ResearchNetwork } from "./http.js";
import { ResearchError } from "./errors.js";

const searchResponse = z.object({
  results: z.array(z.object({
    url: z.string(), title: z.string(), content: z.string().nullish(), text: z.string().nullish(),
    published_date: z.string().nullish(), publishedDate: z.string().nullish(),
  })),
  unresponsive_engines: z.array(z.unknown()).optional(),
});
export interface SearchInput { query: string; max_results?: number; time_range?: "day" | "month" | "year"; provider?: "tavily" | "exa" | "searxng" }

export async function searchWeb(config: NonNullable<ResearchConfig["search"]>, input: SearchInput, signal?: AbortSignal, network?: ResearchNetwork) {
  const limit = input.max_results ?? 6;
  let response: unknown;
  if (config.provider === "searxng") {
    const url = new URL("search", config.baseUrl.replace(/\/?$/, "/"));
    url.searchParams.set("q", input.query);
    url.searchParams.set("format", "json");
    if (input.time_range) url.searchParams.set("time_range", input.time_range);
    response = await serviceJson(url, { method: "GET" }, signal, network);
  } else if (config.provider === "exa") {
    const start = input.time_range ? new Date(Date.now() - ({ day: 1, month: 30, year: 365 }[input.time_range]) * 86_400_000).toISOString() : undefined;
    response = await serviceJson(new URL("https://api.exa.ai/search"), {
      method: "POST", headers: { "x-api-key": config.apiKey, "content-type": "application/json" },
      body: JSON.stringify({ query: input.query, type: "auto", numResults: limit, startPublishedDate: start, contents: { text: { maxCharacters: 1500 } } }),
    }, signal, network);
  } else {
    response = await serviceJson(new URL("https://api.tavily.com/search"), {
      method: "POST", headers: { authorization: `Bearer ${config.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ query: input.query, max_results: limit, time_range: input.time_range,
        search_depth: "basic", include_answer: false, include_raw_content: false, auto_parameters: false }),
    }, signal, network, "tavily");
  }
  const parsed = searchResponse.safeParse(response);
  if (!parsed.success) throw new ResearchError("SEARCH_RESPONSE_INVALID", "搜索服务返回的字段与接口文档不一致。", "请管理员核查搜索服务版本和接口配置；不要将此错误当作没有资料。");
  const seen = new Set<string>();
  let skipped = 0;
  const redact = (value: string) => config.provider !== "searxng" ? value.replaceAll(config.apiKey, "[REDACTED]") : value;
  const results = parsed.data.results.flatMap(result => {
    let url: string;
    // 含服务凭据的异常链接不能交给模型继续访问；日期等元数据也需要过滤和限长。
    if (result.url.length > 4096 || (config.provider !== "searxng" && result.url.includes(config.apiKey))) { skipped++; return []; }
    try { url = publicUrl(result.url).href; } catch { skipped++; return []; }
    if (url.length > 4096) { skipped++; return []; }
    if (seen.has(url)) return [];
    seen.add(url);
    const published = result.published_date ?? result.publishedDate;
    return [{ url, title: redact(result.title).slice(0, 300), snippet: redact(result.content ?? result.text ?? "").slice(0, 1500),
      published_at_claimed: published == null ? null : redact(published).slice(0, 160) }];
  }).slice(0, limit);
  const failed = parsed.data.unresponsive_engines?.length ?? 0;
  if (!results.length && (failed || skipped)) throw new ResearchError("SEARCH_INCOMPLETE", "搜索未取得可用结果，部分引擎失败或返回了不可访问的地址。", "调整查询词或稍后重试；不能据此断定没有相关证据。");
  return {
    query: input.query, provider: config.provider, retrieved_at: new Date().toISOString(), results,
    warnings: ["搜索摘要尚未核查原文；网址去重不代表独立来源去重。发布时间为服务提供的未核实字段。",
      ...(input.time_range ? ["时间范围由搜索服务筛选，仍需核查原文日期；它不等于研究信息截止时间。"] : []),
      ...(failed ? [`${failed} 个搜索引擎未响应；结果可能不完整。`] : []),
      ...(skipped ? [`忽略了 ${skipped} 个非公开或无效地址。`] : [])],
  };
}
