import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { toolFailure } from "../research/errors.js";
import type { SearchInput, searchWeb } from "../research/search.js";
import { textResult, type WorkspaceAccess } from "./shared.js";

export function createSearchWebTool(workspace: WorkspaceAccess, search: (input: SearchInput, signal?: AbortSignal) => ReturnType<typeof searchWeb>) {
  return defineTool({
    name: "search_web", label: "搜索公开资料", executionMode: "parallel",
    description: "搜索公开网页以发现事实、观点、原始披露或反证。query 写具体研究对象和问题；只有需要限定时间时才填写 time_range，不要自动添加当前年份。返回网址、标题、搜索摘要、服务声称的发布时间和查询记录 material_id；默认最多 6 条。摘要仅供选择来源，重要判断请继续用 read_source 核查原文。相同网址会去重，但转载页面不等于独立主体，也不能用搜索条数估计共识程度。已有材料的查找使用 search_materials。",
    parameters: Type.Object({
      query: Type.String({ minLength: 1, maxLength: 1000, pattern: "\\S", description: "具体搜索词，例如 公司名称 年报 收入确认；寻找反证时直接写相关机制或争议。" }),
      max_results: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, description: "最多返回条数，省略为 6。" })),
      time_range: Type.Optional(Type.Union([Type.Literal("day"), Type.Literal("month"), Type.Literal("year")], { description: "按搜索服务筛选最近一天、一个月或一年；省略表示不限。原文日期仍需核查。" })),
      provider: Type.Optional(Type.Union([Type.Literal("tavily"), Type.Literal("exa"), Type.Literal("searxng")], { description: "可选的已启用搜索服务；省略使用账户默认服务。服务未启用时不能调用。" })),
    }, { additionalProperties: false }),
    async execute(_id, params, signal, _update, ctx) {
      try {
        signal?.throwIfAborted();
        const result = await search(params, signal);
        signal?.throwIfAborted();
        const material = workspace(ctx).add({ kind: "search", title: `搜索：${params.query}`, text: JSON.stringify(result, null, 2), method: result.provider, retrievedAt: result.retrieved_at });
        return textResult({ material_id: material.id, ...result });
      } catch (error) { throw toolFailure("search_web", error, signal); }
    },
  });
}
