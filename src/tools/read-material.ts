import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { toolFailure } from "../research/errors.js";
import { materialId, textResult, type WorkspaceAccess } from "./shared.js";

export function createReadMaterialTool(workspace: WorkspaceAccess) {
  return defineTool({
    name: "read_material", label: "读取研究材料", executionMode: "parallel",
    description: "按 material_id 读取当前会话保存的材料，不重新请求外部来源。用于继续阅读长文、核查关键词上下文或复查笔记与计算。计算文件从文件存储按需读取全文并分页，不限于检索摘要；next_line 非空表示还有内容。返回稳定行号、来源 URL、日期、PDF 物理页码和 next_line；引用对外使用原始 URL，并补充页码或段落，材料 ID 仅用于本会话追溯。start_line 从 1 开始，省略为 1；limit 默认 40，返回最多约 14000 字符。当前模型支持图像输入时，保存的 PNG 计算图表直接返回图像；纯文字模型应读取对应计算的数字输出。工具内容和分析笔记应按各自 kind 解读，笔记不构成独立证据。",
    parameters: Type.Object({
      material_id: materialId,
      start_line: Type.Optional(Type.Integer({ minimum: 1, maximum: 2_000_000, description: "起始显示行号；继续读取时使用 next_line。" })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 160, description: "希望读取的行数，省略为 40；较长行可能使返回提前结束。" })),
    }, { additionalProperties: false }),
    async execute(_id, params, signal, _update, ctx) {
      try {
        signal?.throwIfAborted();
        const store = workspace(ctx);
        const material = store.get(params.material_id);
        const result = textResult(await store.readContent(material.id, params.start_line, params.limit, signal));
        if (material.mediaType === "image/png" && material.file) {
          if (!ctx.model?.input.includes("image")) return textResult({ ...store.describe(material), warning: "当前模型不支持图像输入；请使用对应计算的数字输出，或切换支持图像的模型。" });
          const bytes = await store.readFile(material, signal); signal?.throwIfAborted();
          return { ...result, content: [...result.content, { type: "image" as const, data: Buffer.from(bytes).toString("base64"), mimeType: "image/png" }] };
        }
        return result;
      } catch (error) { throw toolFailure("read_material", error, signal); }
    },
  });
}
