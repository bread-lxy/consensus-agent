import type { ConnectionDraft, ModelPreset, PublicConnection } from "@consensus/web-client";
// 仅发送当前接口允许修改的配置；目录中的其它 Pi 参数仍由服务端目录提供。
export function profileOverrides(profile: PublicConnection["profile"]): NonNullable<ConnectionDraft["profile"]> {
  const compat: NonNullable<NonNullable<ConnectionDraft["profile"]>["compat"]> = {};
  for (const key of ["maxTokensField", "supportsDeveloperRole", "supportsStore", "supportsReasoningEffort", "supportsUsageInStreaming"] as const) {
    const value = (profile.compat as Record<string, unknown> | undefined)?.[key];
    if (key === "maxTokensField") { if (value === "max_tokens" || value === "max_completion_tokens") compat[key] = value; }
    else if (typeof value === "boolean") compat[key] = value;
  }
  return { displayName: profile.displayName, contextWindow: profile.contextWindow, maxTokens: profile.maxTokens, reasoning: profile.reasoning, input: profile.input, thinkingLevel: profile.thinkingLevel, ...(Object.keys(compat).length ? { compat } : {}) };
}
export function draftFromConnection(connection: PublicConnection, presets: ModelPreset[]): ConnectionDraft {
  const preset = presets.find(item => item.regions.some(region => region.providerId === connection.providerId));
  const profile = profileOverrides(connection.profile);
  if (connection.api !== "openai-completions") delete profile.compat;
  return { source: connection.source, name: connection.name, modelId: connection.modelId, enabled: connection.enabled, profile,
    ...(connection.source === "builtin" ? { providerId: preset?.id, regionId: preset?.regions.find(region => region.providerId === connection.providerId)?.id } : { api: connection.api === "anthropic-messages" ? "anthropic-messages" : "openai-completions", baseUrl: connection.baseUrl, fullUrl: connection.fullUrl }) };
}
