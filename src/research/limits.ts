import { z } from "zod";

const positive = z.number().int().positive();
export const researchLimitsSchema = z.object({
  maxMaterials: positive.max(100_000).default(300),
  maxFileBytes: positive.default(64 * 1024 * 1024),
  maxTextBytes: positive.default(64 * 1024 * 1024),
  maxSourceBytes: positive.max(12 * 1024 * 1024).default(12 * 1024 * 1024),
  maxOutputBytes: positive.max(4 * 1024 * 1024).default(4 * 1024 * 1024),
  maxReadChars: positive.min(400).max(14_000).default(14_000),
}).strict();
export type ResearchLimits = z.infer<typeof researchLimitsSchema>;
export const defaultResearchLimits: ResearchLimits = researchLimitsSchema.parse({});
export const ARTIFACT_PREVIEW_CHARS = 2000;
export const MAX_LOG_CHARS = 200_000;
// 覆盖代码、转义后的日志、输入引用和最多四项文件错误，计算结束时不会缺少记录空间。
export const CALCULATION_RECORD_BYTES = 2 * 1024 * 1024;
