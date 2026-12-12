import { randomBytes } from "node:crypto";
import { Type } from "typebox";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { createSession } from "../agent.js";
import { ModelError } from "./errors.js";
import type { NetworkDependencies } from "./runtime.js";
import type { ResolvedConnection, VerificationResult } from "./types.js";

export async function verifyConnection(selected: ResolvedConnection, network?: NetworkDependencies): Promise<VerificationResult> {
  const token = randomBytes(12).toString("hex");
  let toolCalls = 0;
  let streamed = false;
  let textAfterTool = "";
  const probe = defineTool({
    name: "connection_probe", label: "连接检查",
    description: "Return a random verification token. Call once with empty arguments.",
    parameters: Type.Object({}, { additionalProperties: false }),
    async execute() {
      toolCalls++;
      return { content: [{ type: "text" as const, text: token }], details: {} };
    },
  });
  let requests = 0;
  const session = await createSession({
    ...selected,
    beforeRequest: async () => {
      if (++requests > 2) throw new ModelError("MODEL_VERIFICATION_LIMIT", "连接验证最多发送两次模型请求。");
      await selected.beforeRequest?.();
    },
  }, { network, verificationTools: [probe] });
  const unsubscribe = session.subscribe(event => {
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      streamed = true;
      if (toolCalls) textAfterTool += event.assistantMessageEvent.delta;
    }
  });
  // Bound malformed providers which repeatedly call the probe.
  const deadline = setTimeout(() => { void session.abort().catch(() => {}); }, 60_000);
  const stopLoop = session.subscribe(event => {
    if (event.type === "turn_end" && toolCalls > 1) void session.abort().catch(() => {});
  });
  try {
    await session.prompt("Call connection_probe exactly once with {}. Read its result, then reply with that exact token and nothing else.");
    const last = session.messages.findLast(m => m.role === "assistant");
    if (!streamed || toolCalls !== 1 || !textAfterTool.includes(token) || last?.role !== "assistant" || last.stopReason !== "stop") {
      throw new Error("Incomplete verification");
    }
    return { streaming: true, toolRoundTrip: true };
  } catch {
    throw new ModelError("MODEL_VERIFICATION_FAILED", "流式输出或工具往返验证失败，请检查密钥、模型能力和接口配置。");
  } finally {
    clearTimeout(deadline);
    unsubscribe(); stopLoop(); session.dispose();
  }
}
