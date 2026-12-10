import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream, type AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";

/** Preserve Pi events and retry messages, removing credentials from provider stream errors. */
export function redactStream(source: AssistantMessageEventStream, apiKey: string, model: Model<Api>): AssistantMessageEventStream {
  const output = createAssistantMessageEventStream();
  const redact = (value: string) => {
    for (const form of new Set([apiKey, encodeURIComponent(apiKey), JSON.stringify(apiKey).slice(1, -1)])) {
      if (form) value = value.replaceAll(form, "[REDACTED]");
    }
    return value;
  };
  void (async () => {
    try {
      for await (const event of source) {
        if (event.type === "error") {
          output.push({ ...event, error: { ...event.error, errorMessage: redact(event.error.errorMessage ?? "模型请求失败。") } });
        } else output.push(event);
      }
    } catch {
      const error: AssistantMessage = {
        role: "assistant", api: model.api, provider: model.provider, model: model.id,
        content: [], stopReason: "error", errorMessage: "模型响应流异常终止。", timestamp: Date.now(),
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      output.push({ type: "error", reason: "error", error });
    } finally { output.end(); }
  })();
  return output;
}
