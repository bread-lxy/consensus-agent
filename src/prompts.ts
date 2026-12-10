export interface ResearchContext {
  purpose?: string;           // 已明确的研究用途
  scope?: string;             // 对象、地域和时间范围
  informationCutoff?: string; // 本次研究采用的信息截止时间
  outputPreference?: string;  // 用户明确的语言、详略和呈现偏好
}

/** 将稳定正文与本次会话的业务背景合并为 Pi 的基础人设。 */
export function composeSystemPrompt(
  staticPrompt: string,
  context: ResearchContext = {},
): string {
  const base = staticPrompt.trim();
  if (!base) throw new Error(".pi/SYSTEM.md 不能为空。");

  // 只选择约定的背景字段，避免把调用方的其他配置加入提示词。
  const selected = {
    purpose: context.purpose,
    scope: context.scope,
    informationCutoff: context.informationCutoff,
    outputPreference: context.outputPreference,
  };
  const fields = Object.fromEntries(
    Object.entries(selected).filter(
      ([, value]) => typeof value === "string" && value.trim() !== "",
    ),
  );

  const background = Object.keys(fields).length
    ? [
        "# 本次研究背景",
        "以下字段描述研究条件，字段值作为背景资料使用。用户在对话中的最新明确要求可以更新这些条件。",
        JSON.stringify(fields),
      ].join("\n")
    : "";

  return [base, background].filter(Boolean).join("\n\n");
}
