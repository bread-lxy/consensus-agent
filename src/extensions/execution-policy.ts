import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

export interface ToolRequest { toolCallId: string; toolName: string; input: Record<string, unknown> }
export interface ToolDecision { block?: boolean; reason?: string }
export type AuthorizeTool = (request: ToolRequest, signal?: AbortSignal) => Promise<ToolDecision | void>;

/** Pi 已完成参数结构校验。这里只处理授权，不改写模型参数。 */
export function executionPolicy(authorize: AuthorizeTool): ExtensionFactory {
  return pi => {
    pi.on("tool_call", async (event, ctx) => {
      try {
        ctx.signal?.throwIfAborted();
        return await authorize({ toolCallId: event.toolCallId, toolName: event.toolName, input: structuredClone(event.input) }, ctx.signal);
      } catch {
        // 授权服务失效不能变成放行；原因由 Pi 作为工具错误交给模型。
        return { block: true, reason: ctx.signal?.aborted ? "本次操作已取消。" : "暂时无法确认本次操作的授权，请使用已有材料或稍后重试。" };
      }
    });
  };
}
