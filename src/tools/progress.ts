import type { AgentToolUpdateCallback } from "@earendil-works/pi-coding-agent";

export interface ResearchProgress { phase: string; message: string }
export interface ResearchToolDetails { progress?: ResearchProgress }

/** 每次报告当前阶段；调用 ID 由 Pi 的工具事件提供。 */
export function progressReporter(onUpdate?: AgentToolUpdateCallback<ResearchToolDetails>, signal?: AbortSignal) {
  let previous: string | undefined;
  return (phase: string, message: string): void => {
    if (signal?.aborted || previous === phase) return;
    previous = phase;
    onUpdate?.({ content: [{ type: "text", text: message }], details: { progress: { phase, message } } });
  };
}
