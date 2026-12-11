import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ResearchError, toolFailure } from "../research/errors.js";
import { renderPdfPage } from "../research/parse.js";
import { materialId, textResult, type WorkspaceAccess } from "./shared.js";

export function createViewPdfPageTool(workspace: WorkspaceAccess) {
  return defineTool({
    name: "view_pdf_page", label: "查看 PDF 原页", executionMode: "parallel",
    description: "将 read_source 已保存的 PDF 某一页渲染为图像，用于核对表格列、单位、脚注、图表及扫描内容。传入 PDF 的 material_id 和从 1 开始的物理页码，页码可能与印刷页码不同。返回原页图像、来源 URL 和页码；不执行 OCR，视觉读取不清楚时应说明缺失信息。仅在当前模型支持图像输入时提供此工具；纯文字阅读优先用 read_material。",
    parameters: Type.Object({
      material_id: materialId,
      page: Type.Integer({ minimum: 1, maximum: 500, description: "PDF 物理页码，从 1 开始，可从 read_material 或 search_materials 结果取得。" }),
    }, { additionalProperties: false }),
    async execute(_id, params, signal, _update, ctx) {
      try {
        signal?.throwIfAborted();
        if (!ctx.model?.input.includes("image")) throw new ResearchError("IMAGE_UNSUPPORTED", "当前模型不支持图像。", "改用 read_material 读取文字，或切换支持图像的模型。");
        const store = workspace(ctx), material = store.get(params.material_id);
        if (material.mediaType !== "application/pdf" || !material.file || !material.url) {
          throw new ResearchError("PDF_REQUIRED", "指定材料不是已读取的 PDF。", "先用 read_source 读取 PDF 网址，再使用它返回的 material_id。");
        }
        const bytes = await store.readFile(material, signal);
        signal?.throwIfAborted();
        const page = await renderPdfPage({ bytes, url: material.url, contentType: "application/pdf", page: params.page }, signal);
        signal?.throwIfAborted();
        return { content: [...textResult({ material_id: material.id, url: material.url, page: params.page, width: page.width, height: page.height }).content,
          { type: "image" as const, data: Buffer.from(page.data).toString("base64"), mimeType: "image/png" }], details: {} };
      } catch (error) { throw toolFailure("view_pdf_page", error, signal); }
    },
  });
}
