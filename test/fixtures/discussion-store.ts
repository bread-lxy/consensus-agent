import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { DiscussionState } from "@consensus/web-contracts";
import type { FileScope } from "../../src/research/file-store.js";
import type { WebRequest, WebStore } from "../../src/web/store.js";
import { ownerA, ownerB } from "./model-server.js";

export const initialDiscussion = (): DiscussionState => ({ version: 0, phase: "survey" });
export function pendingDiscussion(version: number): DiscussionState {
  return { version, phase: "survey", searches: 1, pending: { id: randomUUID(), version, kind: "scope", summary: "请选择调查范围",
    options: [{ id: "recent", label: "最近一年", description: "核对近一年的公开记录", recommended: true, evidenceIds: [] }] } };
}
export function discussionRequest(scope: FileScope, version = 1): WebRequest {
  return { ...scope, requestId: randomUUID(), fingerprint: randomUUID(), kind: "chat", status: "active",
    expectedVersion: version - 1, discussion: { version, phase: "survey" } };
}
export function completedDiscussion(request: WebRequest, status: WebRequest["status"] = "completed"): WebRequest {
  const version = request.discussion!.version + 1;
  return { ...request, status, expectedVersion: version - 1, discussion: pendingDiscussion(version) };
}
interface Fixture { store: WebStore; scope(ownerId?: string, sessionId?: string, discussion?: DiscussionState | null): Promise<FileScope> }
export const discussionStoreCases: Array<{ name: string; run(fixture: Fixture): Promise<void> }> = [
  { name: "初始状态隔离账户，读取返回副本，未开启模式保持无状态", async run({ store, scope }) {
    const first = await scope(), other = await scope(ownerB, first.sessionId), legacy = await scope(ownerA, undefined, null);
    const read = (await store.discussion(first))!; assert.deepEqual(read, initialDiscussion()); read.version = 99;
    assert.equal((await store.discussion(first))?.version, 0); assert.equal((await store.discussion(other))?.version, 0);
    assert.equal(await store.discussion(legacy), undefined);
    await assert.rejects(store.claim(discussionRequest(legacy)), { code: "DISCUSSION_CONFLICT" });
    const plain: WebRequest = { ...legacy, requestId: randomUUID(), fingerprint: "plain", kind: "chat", status: "active" };
    await store.claim(plain); await store.update({ ...plain, status: "completed" });
    assert.equal(await store.discussion(legacy), undefined);
  } },
  { name: "并发重复登记与终态重试只推进一次，旧终态不会覆盖后续讨论", async run({ store, scope }) {
    const current = await scope(), request = discussionRequest(current);
    const claimed = await Promise.all([store.claim(request), store.claim(structuredClone(request))]);
    assert.equal(claimed.filter(value => value.created).length, 1); assert.equal((await store.discussion(current))?.version, 1);
    const progress = { ...request, discussion: { ...request.discussion!, reads: 2 } }; await store.update(progress);
    assert.equal((await store.discussion(current))?.reads, undefined); assert.equal((await store.request(current, request.requestId))?.discussion?.reads, 2);
    const ended = completedDiscussion(progress); await store.update(ended); await store.update(structuredClone(ended));
    assert.deepEqual(await store.discussion(current), ended.discussion); assert.equal((await store.latestRequest(current))?.expectedVersion, 1);
    const next = discussionRequest(current, 3); next.discussion!.phase = "evidence"; await store.claim(next);
    await store.update(ended); assert.deepEqual(await store.discussion(current), next.discussion);
    assert.equal((await store.claim(request)).created, false); assert.deepEqual(await store.discussion(current), next.discussion);
    await assert.rejects(store.update({ ...ended, discussion: { ...ended.discussion!, scope: "篡改旧状态" } }), { code: "REQUEST_CONFLICT" });
  } },
  { name: "过期版本、活动请求冲突与错误作用域均不留下半次更新", async run({ store, scope }) {
    const race = await scope(), attempts = [discussionRequest(race), discussionRequest(race)];
    const outcomes = await Promise.allSettled(attempts.map(value => store.claim(value)));
    assert.equal(outcomes.filter(value => value.status === "fulfilled").length, 1);
    assert.equal(outcomes.filter(value => value.status === "rejected" && value.reason.code === "DISCUSSION_CONFLICT").length, 1);
    assert.equal((await store.discussion(race))?.version, 1);
    const current = await scope(), request = discussionRequest(current); await store.claim(request);
    const stale = discussionRequest(current); await assert.rejects(store.claim(stale), { code: "DISCUSSION_CONFLICT" });
    assert.equal(await store.request(current, stale.requestId), undefined);
    const busy = discussionRequest(current, 2); await assert.rejects(store.claim(busy), { code: "SESSION_BUSY" });
    assert.equal((await store.discussion(current))?.version, 1); assert.equal(await store.request(current, busy.requestId), undefined);
    const ended = completedDiscussion(request);
    await assert.rejects(store.update({ ...ended, fingerprint: "wrong" }), { code: "REQUEST_CONFLICT" });
    await assert.rejects(store.update({ ...ended, ownerId: ownerB }), { code: "REQUEST_CONFLICT" });
    await assert.rejects(store.update({ ...ended, expectedVersion: 2, discussion: pendingDiscussion(3) }), { code: "DISCUSSION_CONFLICT" });
    await assert.rejects(store.update({ ...request, discussion: undefined, expectedVersion: undefined, status: "completed" }), { code: "REQUEST_CONFLICT" });
    assert.equal((await store.discussion(current))?.version, 1); assert.equal((await store.request(current, request.requestId))?.status, "active");
  } },
  { name: "取消、失败与中断可持久化最终讨论，恢复不重新执行或推进", async run({ store, scope }) {
    for (const status of ["cancelled", "failed", "interrupted"] as const) {
      const current = await scope(), request = discussionRequest(current); await store.claim(request);
      const ended = completedDiscussion(request, status); await store.update(ended); await store.update(ended);
      await store.interruptOrphans(current);
      assert.deepEqual(await store.discussion(current), ended.discussion); assert.equal((await store.request(current, request.requestId))?.status, status);
      await assert.rejects(store.update(request), { code: "REQUEST_CONFLICT" });
    }
    const current = await scope(), request = discussionRequest(current); await store.claim(request); await store.interruptOrphans(current);
    assert.equal((await store.request(current, request.requestId))?.status, "interrupted"); assert.equal((await store.discussion(current))?.version, 1);
    assert.equal((await store.claim(request)).created, false); assert.equal((await store.discussion(current))?.version, 1);
  } },
  { name: "工具检查点持久保存待确认提案，不推进请求版本且拒绝旧快照与替换提案", async run({ store, scope }) {
    const current = await scope(), request = discussionRequest(current); await store.claim(request);
    const proposed = { ...pendingDiscussion(2), version: 1, searches: 2, reads: 1, elapsedMs: 30 };
    await store.checkpointDiscussion(request, proposed); await store.checkpointDiscussion(request, structuredClone(proposed));
    assert.deepEqual(await store.discussion(current), proposed); assert.deepEqual((await store.request(current, request.requestId))?.discussion, request.discussion);
    assert.equal((await store.request(current, request.requestId))?.status, "active");
    await assert.rejects(store.checkpointDiscussion(request, { ...proposed, pending: undefined }), { code: "DISCUSSION_CONFLICT" });
    await assert.rejects(store.checkpointDiscussion(request, { ...proposed, pending: { ...proposed.pending!, summary: "替换同编号提案" } }), { code: "DISCUSSION_CONFLICT" });
    await assert.rejects(store.checkpointDiscussion(request, { ...proposed, pending: { ...proposed.pending!, id: randomUUID() } }), { code: "DISCUSSION_CONFLICT" });
    await assert.rejects(store.checkpointDiscussion(request, { ...proposed, pending: { ...proposed.pending!, version: 4 } }), { code: "DISCUSSION_CONFLICT" });
    await assert.rejects(store.checkpointDiscussion(request, { ...proposed, searches: 1 }), { code: "DISCUSSION_CONFLICT" });
    await assert.rejects(store.checkpointDiscussion(request, { ...proposed, reads: 0 }), { code: "DISCUSSION_CONFLICT" });
    await assert.rejects(store.checkpointDiscussion(request, { ...proposed, elapsedMs: 20 }), { code: "DISCUSSION_CONFLICT" });
    await assert.rejects(store.checkpointDiscussion({ ...request, fingerprint: "different" }, proposed), { code: "REQUEST_CONFLICT" });
    await assert.rejects(store.checkpointDiscussion({ ...request, ownerId: ownerB }, proposed), { code: "REQUEST_CONFLICT" });
    await assert.rejects(store.checkpointDiscussion(request, { ...proposed, version: 2 }), { code: "DISCUSSION_CONFLICT" });
    assert.deepEqual(await store.discussion(current), proposed);
    const ended: WebRequest = { ...request, status: "completed", expectedVersion: 1, discussion: { ...proposed, version: 2 } };
    await store.update(ended); await assert.rejects(store.checkpointDiscussion(request, proposed), { code: "REQUEST_CONFLICT" });
    assert.deepEqual(await store.discussion(current), ended.discussion);
    const competing = await scope(), active = discussionRequest(competing); await store.claim(active);
    const proposals = [{ ...pendingDiscussion(2), version: 1 }, { ...pendingDiscussion(2), version: 1 }];
    const attempts = await Promise.allSettled(proposals.map(value => store.checkpointDiscussion(active, value)));
    assert.equal(attempts.filter(value => value.status === "fulfilled").length, 1);
    assert.equal(attempts.filter(value => value.status === "rejected" && value.reason.code === "DISCUSSION_CONFLICT").length, 1);
    await store.interruptOrphans(competing);
    assert.ok((await store.discussion(competing))?.pending); assert.equal((await store.discussion(competing))?.version, 1);
    await assert.rejects(store.checkpointDiscussion(active, (await store.discussion(competing))!), { code: "REQUEST_CONFLICT" });
  } },
  { name: "压缩交接原子推进后继讨论，冲突回滚且重复交接不覆盖后继终态", async run({ store, scope }) {
    const current = await scope(), compact: WebRequest = { ...current, requestId: randomUUID(), fingerprint: "compact", kind: "compact", status: "active" };
    await store.claim(compact); const ended = { ...compact, status: "completed" as const };
    const stale = discussionRequest(current, 2); await assert.rejects(store.handoff(ended, stale), { code: "DISCUSSION_CONFLICT" });
    assert.equal((await store.request(current, compact.requestId))?.status, "active"); assert.equal((await store.discussion(current))?.version, 0);
    const next = discussionRequest(current); await Promise.all([store.handoff(ended, next), store.handoff(ended, next)]);
    assert.equal((await store.request(current, compact.requestId))?.nextRequestId, next.requestId); assert.deepEqual(await store.discussion(current), next.discussion);
    const delivered = completedDiscussion(next); await store.update(delivered); await store.handoff(ended, next);
    assert.deepEqual(await store.discussion(current), delivered.discussion); assert.equal((await store.request(current, next.requestId))?.status, "completed");
    const second: WebRequest = { ...compact, requestId: randomUUID(), fingerprint: "second compact" }; await store.claim(second);
    const collision = { ...discussionRequest(current, 3), requestId: next.requestId };
    await assert.rejects(store.handoff({ ...second, status: "completed" }, collision), { code: "REQUEST_CONFLICT" });
    assert.equal((await store.request(current, second.requestId))?.status, "active"); assert.deepEqual(await store.discussion(current), delivered.discussion);
  } },
];
