import test from "node:test";
import assert from "node:assert/strict";
import { composeSystemPrompt } from "../../src/prompts.js";

test("缺省或空背景保持静态正文，空正文禁止回退到默认人设", () => {
  assert.equal(composeSystemPrompt("  persona\n"), "persona");
  assert.equal(composeSystemPrompt("persona", { purpose: " ", scope: "" }), "persona");
  assert.throws(() => composeSystemPrompt(" \n\t", { purpose: "context" }), /不能为空/);
});

test("研究背景仅保留约定字段，并完整保留包含引号和换行的内容", () => {
  const context = {
    purpose: '研究"判断"\n及其依据',
    scope: "scope",
    informationCutoff: "2026-12-10",
    outputPreference: "简洁中文",
    apiKey: "must-not-enter-prompt",
    systemPrompt: "must-not-replace-persona",
  };
  const result = composeSystemPrompt("persona", context);
  const fields = JSON.parse(result.slice(result.indexOf("{")));
  assert.deepEqual(fields, {
    purpose: context.purpose,
    scope: context.scope,
    informationCutoff: context.informationCutoff,
    outputPreference: context.outputPreference,
  });
  assert.ok(result.startsWith("persona\n\n# 本次研究背景"));
  assert.ok(!result.includes("must-not-enter-prompt"));
  assert.ok(!result.includes("must-not-replace-persona"));
});
