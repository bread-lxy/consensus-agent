import test from "node:test";
import assert from "node:assert/strict";
import { listPresets, normalizeConnection } from "../../src/models/catalog.js";
import { ConnectionDraftSchema } from "../../src/models/types.js";
import { connectionId, draft, ownerA } from "../fixtures/model-server.js";

test("预设供应商及地区、未知容量、协议字段校验", () => {
  assert.equal(listPresets().length, 6);
  const qwen = listPresets().find(p => p.id === "qwen")!;
  assert.equal(qwen.regions.length, 3);
  assert.ok(qwen.regions.every(r => r.models.length === 0));
  const normalized = normalizeConnection(ownerA, connectionId, ConnectionDraftSchema.parse(draft));
  assert.equal(normalized.profile.pricing, null);
  assert.equal(normalized.providerId, "custom-" + connectionId);
  assert.throws(() => normalizeConnection(ownerA, connectionId, ConnectionDraftSchema.parse({ ...draft, profile: undefined })), { code: "MODEL_CONFIG_INVALID" });
  assert.throws(() => normalizeConnection(ownerA, connectionId, ConnectionDraftSchema.parse({ ...draft, profile: { contextWindow: 1000, maxTokens: 2000 } })), { code: "MODEL_CONFIG_INVALID" });
  assert.throws(() => ConnectionDraftSchema.parse({ ...draft, profile: { arbitrary: 1 } }));
  assert.throws(() => ConnectionDraftSchema.parse({ ...draft, apiKey: "" }));
});

test("内置模型不允许替换官方端点，自定义名称不套用官方容量", () => {
  const builtin = { source: "builtin", name: "Claude", providerId: "anthropic", modelId: "claude-sonnet-4-6", apiKey: "dummy" };
  const normalized = normalizeConnection(ownerA, connectionId, ConnectionDraftSchema.parse(builtin));
  assert.equal(normalized.profile.source, "catalog");
  assert.equal(normalized.baseUrl, "https://api.anthropic.com");
  assert.throws(() => normalizeConnection(ownerA, connectionId, ConnectionDraftSchema.parse({ ...builtin, baseUrl: "https://another.example" })));
  assert.throws(() => normalizeConnection(ownerA, connectionId, ConnectionDraftSchema.parse({ ...draft, modelId: "claude-sonnet-4-6", profile: undefined })));
});
