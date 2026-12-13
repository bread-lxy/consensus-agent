import type { MaterialDescription } from "@consensus/web-client";
export const materialLabels = { source: "原始来源", search: "搜索记录", note: "研究笔记", calculation: "计算记录", artifact: "计算文件" };
export function materialDate(value?: string) {
  // 仅日期的来源声明不转换时区；带时刻的记录使用用户当地时间。
  if (value && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  return value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString("zh-CN") : value || "未记录";
}
export function sourceGroup(material: Pick<MaterialDescription, "url">) { try { return material.url ? new URL(material.url).hostname : ""; } catch { return ""; } }
export function materialType(material: MaterialDescription) { const media = material.media_type ?? material.file?.mediaType; return media === "application/pdf" ? "PDF" : media?.startsWith("image/") ? "图像" : materialLabels[material.kind]; }
