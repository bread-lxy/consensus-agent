import assert from "node:assert/strict";
import { parseArgs } from "node:util";
import { createSession } from "./agent.js";
import { loadResearchConfig } from "./tools/index.js";

async function check(): Promise<void> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("离线检查禁止网络请求。");
  };
  try {
    const session = await createSession({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      apiKey: "offline-check-not-a-credential",
    });
    try {
      assert.equal(session.model?.id, "claude-sonnet-4-6");
      assert.deepEqual(session.getActiveToolNames().sort(), ["read_material", "read_source", "save_note", "search_materials", "view_pdf_page"].sort());
      assert.equal(session.sessionManager.getSessionFile(), undefined);
      assert.ok(session.systemPrompt.includes("Consensus Agent"));
      assert.doesNotMatch(session.systemPrompt, /coding assistant|<project_context>|<skills>/i);
      console.log("Pi 1.8.0 离线检查通过：研究工具白名单已启用，默认编码工具未启用，未调用模型。");
    } finally {
      session.dispose();
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    options: { check: { type: "boolean" }, help: { type: "boolean", short: "h" } },
    allowPositionals: true,
  });
  if (values.help) {
    console.log('用法：pnpm dev "你的问题"\n离线检查：pnpm check');
    return;
  }
  if (values.check) {
    if (positionals.length) throw new Error("--check 不接受提示词。");
    await check();
    return;
  }
  const prompt = positionals.join(" ").trim();
  if (!prompt) throw new Error('请提供提示词，例如：pnpm dev "你好"。');

  const session = await createSession({
    provider: process.env.PI_PROVIDER ?? "",
    model: process.env.PI_MODEL ?? "",
    apiKey: process.env.PI_API_KEY ?? "",
  }, { research: loadResearchConfig() });
  const unsubscribe = session.subscribe((event) => {
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      process.stdout.write(event.assistantMessageEvent.delta);
    }
  });
  const interrupt = () => {
    process.exitCode = 130;
    void session.abort().catch(() => session.dispose());
  };
  const terminate = () => {
    process.exitCode = 143;
    void session.abort().catch(() => session.dispose());
  };
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", terminate);
  try {
    await session.prompt(prompt);
    const lastAnswer = session.messages.findLast((message) => message.role === "assistant");
    if (lastAnswer?.role === "assistant" && lastAnswer.stopReason === "error") {
      throw new Error(lastAnswer.errorMessage ?? "模型请求失败。");
    }
    process.stdout.write("\n");
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
    unsubscribe();
    session.dispose();
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "运行失败。";
  const key = process.env.PI_API_KEY?.trim();
  console.error(key ? message.replaceAll(key, "[REDACTED]") : message);
  process.exitCode ??= 1;
});
