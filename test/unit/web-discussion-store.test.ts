import test from "node:test";
import { randomUUID } from "node:crypto";
import { MemoryWebStore } from "../fixtures/web.js";
import { discussionStoreCases, initialDiscussion } from "../fixtures/discussion-store.js";
import { ownerA } from "../fixtures/model-server.js";
for (const entry of discussionStoreCases) test("内存讨论状态：" + entry.name, async () => {
  const store = new MemoryWebStore();
  await entry.run({ store, scope: async (ownerId = ownerA, sessionId = randomUUID(), discussion = initialDiscussion()) => {
    const scope = { ownerId, sessionId }; await store.bind(scope, { source: "personal", connectionId: randomUUID(), providerId: "mock", modelId: "mock", identity: "hash" },
      { requestId: randomUUID(), fingerprint: "create", question: "测试研究", discussion: discussion ?? undefined }); return scope;
  } });
});
