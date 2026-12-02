import { randomUUID } from "node:crypto";
import type { ResearchEvent } from "@consensus/contracts";
import { describe, expect, it } from "vitest";
import { ResearchNotebook } from "../src/domain/research.js";
import { ResearchService } from "../src/domain/service.js";
import {
  type NativeSearchRecord,
  observeNativeSearch,
  pendingNativeSearches,
} from "../src/runtime/native-search.js";
import {
  claimInput,
  consensusInput,
  defaultCriteria,
  MemoryRepository,
  makeEvidence,
  makeTask,
  NOW,
} from "./domain-fixtures.js";

class ClockRepository extends MemoryRepository {
  clock = new Date(NOW);
  override async appendEvent(
    taskId: string,
    type: string,
    data: Record<string, unknown>,
  ): Promise<ResearchEvent> {
    const event = await super.appendEvent(taskId, type, data);
    event.timestamp = this.clock.toISOString();
    return event;
  }
}
const plan = {
  objective: "核查公开需求观点",
  propositions: ["行业需求变化"],
  actorTypes: ["企业"],
  regions: ["全球"],
  period: "2026年度",
  sourceTypes: ["原始公告"],
  inclusionRules: ["原文可核查"],
  exclusionRules: ["转载"],
};
async function setup() {
  const repo = new ClockRepository(),
    task = makeTask(repo);
  const notebook = new ResearchNotebook(repo, { now: () => repo.clock });
  await notebook.saveSamplingPlan(task.id, plan);
  return { repo, task, notebook };
}
function event(
  itemId: string,
  completed: boolean,
  overrides: Record<string, unknown> = {},
) {
  return {
    method: completed ? "item/completed" : "item/started",
    params: {
      threadId: "author-thread",
      turnId: "author-turn",
      item: {
        type: "webSearch",
        id: itemId,
        query: "公开需求下降证据",
        action: completed
          ? {
              type: "search",
              queries: ["公开需求下降证据", "客户需求减少公告"],
            }
          : { type: "other" },
        ...overrides,
      },
    },
  };
}
async function observed(
  context: Awaited<ReturnType<typeof setup>>,
  itemId = randomUUID(),
  results: unknown = null,
) {
  await observeNativeSearch(
    context.repo,
    context.task.id,
    event(itemId, false),
  );
  context.repo.clock = new Date(context.repo.clock.getTime() + 1000);
  await observeNativeSearch(
    context.repo,
    context.task.id,
    event(itemId, true, { results }),
  );
  return itemId;
}
async function freeze(context: Awaited<ReturnType<typeof setup>>) {
  const { repo, task, notebook } = context;
  const service = new ResearchService(repo, { now: () => repo.clock });
  await service.freezeCriteria(task.id, { criteria: defaultCriteria });
  const prop = await notebook.saveProposition(task.id, {
    label: "全球行业需求增长",
    scope: {
      entity: "行业",
      metric: "需求",
      geography: "全球",
      period: "2026年",
      direction: "增长",
    },
  });
  const evidence = makeEvidence(task.id);
  await repo.saveEntity("evidence", evidence);
  const claim = await service.addClaim(task.id, {
    ...claimInput(evidence.id),
    propositionId: prop.id,
  });
  await service.freezeConsensus(task.id, consensusInput([claim.id]));
  return prop;
}
describe("trusted Codex native search records", () => {
  it("accepts the official null-start action and retains runtime timestamps with the server audit clock", async () => {
    const c = await setup();
    const startedAtMs = c.repo.clock.getTime() - 250;
    await observeNativeSearch(
      c.repo,
      c.task.id,
      event("official-item", false, {
        query: "",
        action: null,
        results: null,
        startedAtMs,
        completedAtMs: null,
      }),
    );
    c.repo.clock = new Date(c.repo.clock.getTime() + 1000);
    await observeNativeSearch(
      c.repo,
      c.task.id,
      event("official-item", true, {
        action: {
          type: "search",
          query: "site:openai.com Codex",
          queries: null,
        },
        results: [
          {
            type: "text_result",
            ref_id: "turn0search0",
            domain: "openai.com",
            url: "https://openai.com/codex/",
            title: "Codex",
            snippet: "Official result",
          },
        ],
        startedAtMs,
        completedAtMs: startedAtMs + 1000,
      }),
    );
    const record = await c.notebook.recordNativeSearch(c.task.id, {
      nativeItemId: "official-item",
      purpose: "sampling",
    });
    expect(record.query).toBe("site:openai.com Codex");
    expect(record.resultSetAvailable).toBe(true);
    expect(record.results).toHaveLength(1);
    expect(record.nativeAudit).toMatchObject({
      startedAt: new Date(startedAtMs + 250).toISOString(),
      completedAt: c.repo.clock.toISOString(),
      runtimeStartedAt: new Date(startedAtMs).toISOString(),
      runtimeCompletedAt: new Date(startedAtMs + 1000).toISOString(),
    });
  });
  it("records original events and distinguishes unavailable results from an empty result set", async () => {
    const c = await setup(),
      itemId = await observed(c);
    const pending = await pendingNativeSearches(c.repo, c.task.id);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      nativeItemId: itemId,
      resultSetAvailable: false,
      resultCount: null,
    });
    const record = await c.notebook.recordNativeSearch(c.task.id, {
      nativeItemId: itemId,
      purpose: "sampling",
    });
    expect(record).toMatchObject({
      provider: "codex",
      query: "公开需求下降证据\n客户需求减少公告",
      status: "succeeded",
      resultSetAvailable: false,
      results: [],
      nativeAudit: {
        nativeItemId: itemId,
        threadId: "author-thread",
        turnId: "author-turn",
        startEventId: expect.any(String),
        completionEventId: expect.any(String),
      },
    });
    expect(record.warnings).toHaveLength(1);
    expect(await pendingNativeSearches(c.repo, c.task.id)).toEqual([]);
    const emptyId = await observed(c, randomUUID(), []);
    expect(
      await c.notebook.recordNativeSearch(c.task.id, {
        nativeItemId: emptyId,
        purpose: "sampling",
      }),
    ).toMatchObject({ resultSetAvailable: true, results: [] });
  });
  it("uses only actual native queries/results and rejects invented or cross-task IDs", async () => {
    const c = await setup();
    const itemId = await observed(c, randomUUID(), [
      {
        type: "text_result",
        url: "https://example.com/report",
        title: "Original report",
        snippet: "source hint",
      },
    ]);
    const [native] = await c.repo.listEntities<NativeSearchRecord>(
      c.task.id,
      "native_searches",
    );
    const record = await c.notebook.recordSearch(c.task.id, {
      provider: "codex",
      nativeSearchId: native!.id,
      query: "invented query",
      results: [{ url: "https://fake.invalid", title: "fake" }],
      status: "succeeded",
      purpose: "sampling",
    });
    expect(record.query).not.toContain("invented");
    expect(record.results[0]?.url).toBe("https://example.com/report");
    await expect(
      c.notebook.recordNativeSearch(c.task.id, {
        nativeItemId: "invented",
        purpose: "sampling",
      }),
    ).rejects.toMatchObject({ code: "NATIVE_SEARCH_NOT_VERIFIED" });
    const another = makeTask(c.repo);
    await c.notebook.saveSamplingPlan(another.id, plan);
    await expect(
      c.notebook.recordNativeSearch(another.id, {
        nativeItemId: itemId,
        purpose: "sampling",
      }),
    ).rejects.toMatchObject({ code: "NATIVE_SEARCH_NOT_VERIFIED" });
  });
  it("deduplicates event replay and keeps registration immutable across later consensus freeze", async () => {
    const c = await setup(),
      itemId = await observed(c);
    const first = (
      await c.repo.listEntities<NativeSearchRecord>(
        c.task.id,
        "native_searches",
      )
    )[0];
    c.repo.clock = new Date(c.repo.clock.getTime() + 1000);
    await observeNativeSearch(c.repo, c.task.id, event(itemId, false));
    await observeNativeSearch(
      c.repo,
      c.task.id,
      event(itemId, true, { query: "tampered" }),
    );
    expect(await c.repo.listEntities(c.task.id, "native_searches")).toEqual([
      first,
    ]);
    const registered = await c.notebook.recordNativeSearch(c.task.id, {
      nativeItemId: itemId,
      purpose: "sampling",
    });
    const prop = await freeze(c);
    expect(
      await c.notebook.recordNativeSearch(c.task.id, {
        nativeItemId: itemId,
        purpose: "sampling",
      }),
    ).toEqual(registered);
    await expect(
      c.notebook.recordNativeSearch(c.task.id, {
        nativeItemId: itemId,
        purpose: "counter_evidence",
        propositionId: prop.id,
      }),
    ).rejects.toMatchObject({ code: "NATIVE_SEARCH_ALREADY_RECORDED" });
  });
  it("refuses terminal-only, incomplete, failed and non-search web operations", async () => {
    const c = await setup();
    for (const [id, start, extra] of [
      ["without-start", false, {}],
      [
        "failed",
        true,
        { status: "failed", error: { message: "upstream failure" } },
      ],
      [
        "open",
        true,
        { action: { type: "openPage", url: "https://example.com" } },
      ],
    ] as const) {
      if (start) await observeNativeSearch(c.repo, c.task.id, event(id, false));
      await observeNativeSearch(c.repo, c.task.id, event(id, true, extra));
      await expect(
        c.notebook.recordNativeSearch(c.task.id, {
          nativeItemId: id,
          purpose: "sampling",
        }),
      ).rejects.toMatchObject({ code: "NATIVE_SEARCH_NOT_VERIFIED" });
    }
    await observeNativeSearch(c.repo, c.task.id, event("pending", false));
    await expect(
      c.notebook.recordNativeSearch(c.task.id, {
        nativeItemId: "pending",
        purpose: "sampling",
      }),
    ).rejects.toMatchObject({ code: "NATIVE_SEARCH_NOT_VERIFIED" });
  });
  it("does not allow a sampling plan to be invented after an observed native search", async () => {
    const repo = new ClockRepository(),
      task = makeTask(repo),
      notebook = new ResearchNotebook(repo, { now: () => repo.clock });
    await observeNativeSearch(repo, task.id, event("early", false));
    await expect(
      notebook.saveSamplingPlan(task.id, plan),
    ).rejects.toMatchObject({ code: "LATE_SAMPLING_PLAN" });
  });
  it("refuses queries that began before their plan and before the corresponding frozen consensus", async () => {
    const c = await setup();
    c.repo.clock = new Date(NOW.getTime() - 1000);
    const early = await observed(c);
    c.repo.clock = new Date(NOW.getTime() + 1000);
    await expect(
      c.notebook.recordNativeSearch(c.task.id, {
        nativeItemId: early,
        purpose: "sampling",
      }),
    ).rejects.toMatchObject({ code: "NATIVE_SEARCH_BEFORE_PLAN" });
    const beforeFreeze = await observed(c);
    c.repo.clock = new Date(c.repo.clock.getTime() + 1000);
    const prop = await freeze(c);
    await expect(
      c.notebook.recordNativeSearch(c.task.id, {
        nativeItemId: beforeFreeze,
        purpose: "counter_evidence",
        propositionId: prop.id,
      }),
    ).rejects.toMatchObject({ code: "NATIVE_SEARCH_BEFORE_CONSENSUS" });
    await expect(
      c.notebook.recordNativeSearch(c.task.id, {
        nativeItemId: beforeFreeze,
        purpose: "sampling",
      }),
    ).rejects.toMatchObject({ code: "SAMPLING_ALREADY_FROZEN" });
  });
  it("registers a real counter-search only after its proposition's consensus freeze", async () => {
    const c = await setup();
    const prop = await freeze(c);
    c.repo.clock = new Date(NOW.getTime() + 1000);
    const itemId = await observed(c);
    const registered = await c.notebook.recordNativeSearch(c.task.id, {
      nativeItemId: itemId,
      purpose: "counter_evidence",
      propositionId: prop.id,
    });
    expect(registered).toMatchObject({
      provider: "codex",
      purpose: "counter_evidence",
      propositionId: prop.id,
      status: "succeeded",
    });
    const other = await c.notebook.saveProposition(c.task.id, {
      label: "其他地区需求",
      scope: {
        entity: "行业",
        metric: "需求",
        geography: "其他地区",
        period: "2026年",
        direction: "增长",
      },
    });
    const otherSearch = await observed(c);
    await expect(
      c.notebook.recordNativeSearch(c.task.id, {
        nativeItemId: otherSearch,
        purpose: "counter_evidence",
        propositionId: other.id,
      }),
    ).rejects.toMatchObject({ code: "NATIVE_SEARCH_BEFORE_CONSENSUS" });
  });
  it("does not downgrade a complete result set when one result is absent from the claimed search", async () => {
    const c = await setup();
    const id = await observed(c, randomUUID(), [
      { url: "https://example.com/a", title: "Known result" },
    ]);
    const record = await c.notebook.recordNativeSearch(c.task.id, {
      nativeItemId: id,
      purpose: "sampling",
    });
    expect(record.resultSetAvailable).toBe(true);
    expect(record.results.some((r) => r.url === "https://example.com/b")).toBe(
      false,
    );
  });
});
