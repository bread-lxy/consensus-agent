import { describe, expect, it, vi } from "vitest";
import { AnthropicRuntime } from "../src/runtime/anthropic.js";

function streamResponse(text: string, stopReason = "end_turn") {
  const payload = [
    `event: content_block_start\ndata: ${JSON.stringify({ content_block: { type: "text", text: "" } })}`,
    `event: content_block_delta\ndata: ${JSON.stringify({ delta: { type: "text_delta", text } })}`,
    `event: message_delta\ndata: ${JSON.stringify({ delta: { stop_reason: stopReason } })}`,
    "event: message_stop\ndata: {}",
    "",
  ].join("\n");
  return new Response(payload, {
    headers: { "content-type": "text/event-stream" },
  });
}

describe("Anthropic Messages runtime adapter", () => {
  it("keeps the shared turn contract while streaming an assistant response", async () => {
    const fetch = vi.fn(async () => streamResponse("共识画像已完成"));
    vi.stubGlobal("fetch", fetch);
    const emitted: string[] = [];
    const runtime = new AnthropicRuntime({
      baseUrl: "https://example.test/v1",
      apiKey: "secret",
      model: "claude-test",
      providerId: "custom_anthropic",
      onEvent: (value) => {
        emitted.push(value.method);
      },
    });
    await runtime.start();
    const thread = await runtime.startThread();
    const turn = await runtime.runTurn({
      threadId: thread.threadId,
      prompt: "提取共识画像",
    });
    expect(turn.status).toBe("completed");
    expect(turn.text).toBe("共识画像已完成");
    expect(emitted).toEqual([
      "turn/started",
      "item/agentMessage/delta",
      "item/completed",
      "turn/completed",
    ]);
    expect(fetch).toHaveBeenCalledWith(
      "https://example.test/v1/messages",
      expect.objectContaining({ method: "POST" }),
    );
    vi.unstubAllGlobals();
  });

  it("parses structured review output without exposing the provider protocol", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => streamResponse('{"passed":true}')),
    );
    const runtime = new AnthropicRuntime({
      baseUrl: "https://example.test",
      apiKey: "secret",
      model: "claude-test",
      providerId: "custom_anthropic",
    });
    await runtime.start();
    const review = await runtime.review({
      prompt: "检查报告",
      outputSchema: {
        type: "object",
        properties: { passed: { type: "boolean" } },
      },
    });
    expect(review.output).toEqual({ passed: true });
    expect(review.model).toBe("claude-test");
    vi.unstubAllGlobals();
  });
});
