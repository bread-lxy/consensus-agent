import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

export interface UserPreferences { language?: string; detail?: string; format?: string }
export interface RequestContext { preferences?: UserPreferences; notices?: string[] }
const customType = "consensus.runtime-context";

/** 快照只用于当前请求；不追加到 Pi 历史，也不改变研究阶段。 */
export function requestContext(read: () => RequestContext): ExtensionFactory {
  return pi => {
    pi.on("context", event => {
      const snapshot = read();
      const preferences = Object.fromEntries(Object.entries(snapshot.preferences ?? {})
        .filter(([key, value]) => ["language", "detail", "format"].includes(key) && typeof value === "string" && value.trim())
        .map(([key, value]) => [key, value!.slice(0, 500)]));
      const notices = (snapshot.notices ?? []).slice(-8).map(text => text.slice(0, 1500));
      if (!Object.keys(preferences).length && !notices.length) return;
      const messages = event.messages.filter(message => message.role !== "custom" || message.customType !== customType);
      return { messages: [{ role: "custom" as const, customType, display: false, timestamp: Date.now(), content: [{
        type: "text" as const,
        text: "运行背景。偏好仅用于表达方式，用户在本次对话中的明确要求优先。运行状态用于判断工具是否可用。\n" + JSON.stringify({ preferences, notices }),
      }] }, ...messages] };
    });
  };
}
