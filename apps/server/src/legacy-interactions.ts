import { createHash } from "node:crypto";
import { AskUserInput, PlanContent } from "@consensus/contracts";

// Fingerprints of the retired, byte-for-byte templates. Recognition only:
// these records must never be generated as a substitute for model output.
const questionsHash =
  "317d6605af3646c9ffceabf8ea8f552c0b0d319aeca54eb2bcb3c759836751e1";
const planHash =
  "41cdbb6dde6ce4336b2910841a292797e1a3528219c9ed86b52813d2d3a8a6c3";
const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function isLegacyQuestions(value: unknown, topic: string): boolean {
  const parsed = AskUserInput.safeParse(value);
  return (
    parsed.success &&
    parsed.data.title === "请确认研究范围" &&
    parsed.data.reason ===
      `为了把“${topic}”研究成可执行的公开资料任务，请先确认研究用途、覆盖范围和交付形式。每项都可以直接填写补充要求。` &&
    hash(parsed.data.questions) === questionsHash
  );
}

export function isLegacyPlan(value: unknown, topic: string): boolean {
  const parsed = PlanContent.safeParse(value);
  if (!parsed.success) return false;
  const { objective, ...content } = parsed.data;
  return (
    objective ===
      `围绕“${topic}”建立可追溯的共识画像，并从公开证据中筛选有明确机制、相反证据和失败条件的待验证判断。` &&
    hash(content) === planHash
  );
}
