import { describe, expect, it } from "vitest";
import { TrialBudget, type TrialBudgetOptions } from "../src/trial-budget.js";
import { MemoryRepository } from "./domain-fixtures.js";

const limits: TrialBudgetOptions = {
  dailyRequests: 45,
  dailyTasks: 1,
  maxConcurrent: 1,
  requestsPerMinute: 18,
};

describe("durable platform trial budget", () => {
  it("counts actual requests atomically across clients and restarts, including retries", async () => {
    const repo = new MemoryRepository();
    const options = { ...limits, dailyRequests: 3 };
    const a = new TrialBudget(repo, options);
    const b = new TrialBudget(repo, options);
    const attempts = await Promise.allSettled([
      a.consume("task"),
      b.consume("task"),
      a.consume("task"),
      b.consume("task"),
    ]);
    expect(attempts.filter((item) => item.status === "fulfilled")).toHaveLength(
      3,
    );
    expect(await new TrialBudget(repo, options).status()).toMatchObject({
      remainingRequests: 0,
    });
    await expect(b.consume("task")).rejects.toMatchObject({
      code: "TRIAL_QUOTA_EXHAUSTED",
      statusCode: 429,
    });
  });

  it("admits one new research per account per day but allows its continuation", async () => {
    const repo = new MemoryRepository();
    let time = new Date("2026-11-30T23:59:00Z");
    const budget = new TrialBudget(repo, limits, () => time);
    const attempts = await Promise.allSettled([
      budget.admit("alice", "a"),
      budget.admit("alice", "b"),
    ]);
    expect(attempts.filter((item) => item.status === "fulfilled")).toHaveLength(
      1,
    );
    await budget.admit("alice", "a");
    await budget.admit("bob", "c");
    expect(await budget.status("alice")).toMatchObject({
      remainingTasks: 0,
      resetAt: "2026-12-01T00:00:00.000Z",
    });
    time = new Date("2026-12-01T00:00:01Z");
    await budget.admit("alice", "b");
    await budget.admit("alice", "a");
    expect(await budget.status("alice")).toMatchObject({ remainingTasks: 0 });
  });

  it("serializes free research and releases the slot without refunding requests", async () => {
    const budget = new TrialBudget(new MemoryRepository(), limits);
    await budget.consume("first");
    await expect(budget.consume("second")).rejects.toMatchObject({
      code: "TRIAL_BUSY",
    });
    await budget.release("first");
    await budget.consume("second");
    expect(await budget.status()).toMatchObject({ remainingRequests: 43 });
  });

  it("respects the smaller upstream allowance and a per-minute request cap", async () => {
    const repo = new MemoryRepository();
    let time = new Date("2026-11-30T00:00:00Z");
    const budget = new TrialBudget(repo, limits, () => time);
    for (let i = 0; i < 18; i++) await budget.consume("a");
    await expect(budget.consume("a")).rejects.toMatchObject({
      code: "TRIAL_RATE_LIMIT",
      resetAt: "2026-11-30T00:01:01.000Z",
    });
    time = new Date("2026-11-30T00:01:02Z");
    await budget.syncRemaining(1);
    await budget.consume("a");
    await expect(budget.consume("a")).rejects.toMatchObject({
      code: "TRIAL_QUOTA_EXHAUSTED",
    });
  });

  it("accepts administrator limits above the previous daily and minute ceilings", async () => {
    const repo = new MemoryRepository();
    const budget = new TrialBudget(repo, {
      dailyRequests: 60,
      dailyTasks: 5,
      maxConcurrent: 4,
      requestsPerMinute: 60,
    });
    for (let i = 0; i < 5; i++) await budget.admit("alice", `task-${i}`);
    await expect(budget.admit("alice", "sixth")).rejects.toMatchObject({
      code: "TRIAL_ACCOUNT_LIMIT",
    });
    for (let i = 0; i < 60; i++) await budget.consume("task-0");
    await expect(budget.consume("task-0")).rejects.toMatchObject({
      code: "TRIAL_QUOTA_EXHAUSTED",
    });
    expect(await budget.status("alice")).toMatchObject({
      remainingRequests: 0,
      remainingTasks: 0,
    });
  });

  it("shares configurable concurrent slots across clients and restarts", async () => {
    const repo = new MemoryRepository();
    const options = { ...limits, maxConcurrent: 2 };
    const a = new TrialBudget(repo, options);
    const b = new TrialBudget(repo, options);
    const attempts = await Promise.allSettled([
      a.consume("first"),
      b.consume("second"),
      a.consume("third"),
    ]);
    expect(attempts.map((attempt) => attempt.status)).toEqual([
      "fulfilled",
      "fulfilled",
      "rejected",
    ]);
    expect(attempts[2]).toMatchObject({ reason: { code: "TRIAL_BUSY" } });
    // Further calls from either admitted task do not claim another slot.
    await a.consume("first");
    await b.consume("second");
    const restarted = new TrialBudget(repo, options);
    await expect(restarted.consume("third")).rejects.toMatchObject({
      code: "TRIAL_BUSY",
    });
    await restarted.release("unrelated");
    await expect(restarted.consume("third")).rejects.toMatchObject({
      code: "TRIAL_BUSY",
    });
    await restarted.release("first");
    await restarted.consume("third");
    await expect(restarted.consume("fourth")).rejects.toMatchObject({
      code: "TRIAL_BUSY",
    });
    expect(await restarted.status()).toMatchObject({ remainingRequests: 40 });
  });

  it("lets admitted tasks finish when an administrator lowers concurrency", async () => {
    const repo = new MemoryRepository();
    const original = new TrialBudget(repo, { ...limits, maxConcurrent: 2 });
    await original.consume("first");
    await original.consume("second");
    const reduced = new TrialBudget(repo, limits);
    await reduced.consume("first");
    await reduced.consume("second");
    await expect(reduced.consume("third")).rejects.toMatchObject({
      code: "TRIAL_BUSY",
    });
    await reduced.release("first");
    await expect(reduced.consume("third")).rejects.toMatchObject({
      code: "TRIAL_BUSY",
    });
    await reduced.release("second");
    await reduced.consume("third");
  });

  it("recovers expired slots while retaining a renewed task's slot", async () => {
    const repo = new MemoryRepository();
    let time = new Date("2026-11-30T12:00:00Z");
    const budget = new TrialBudget(
      repo,
      { ...limits, maxConcurrent: 2 },
      () => time,
    );
    await budget.consume("abandoned");
    await budget.consume("active");
    time = new Date("2026-11-30T12:04:00Z");
    await budget.consume("active");
    time = new Date("2026-11-30T12:05:01Z");
    await budget.consume("new");
    await expect(budget.consume("overflow")).rejects.toMatchObject({
      code: "TRIAL_BUSY",
    });
    expect(await budget.status()).toMatchObject({ remainingRequests: 41 });
  });

  it("migrates an existing single lease without erasing usage or account admissions", async () => {
    const repo = new MemoryRepository();
    const time = new Date("2026-11-30T12:00:00Z");
    await repo.setSetting("platform-trial:budget:v1", {
      date: "2026-11-30",
      requests: 7,
      accounts: { alice: 1 },
      upstreamRemaining: 20,
      lease: { taskId: "existing", expiresAt: time.getTime() + 120000 },
      recentRequests: [time.getTime()],
    });
    const budget = new TrialBudget(
      repo,
      { ...limits, maxConcurrent: 2 },
      () => time,
    );
    await budget.consume("new");
    await expect(budget.consume("overflow")).rejects.toMatchObject({
      code: "TRIAL_BUSY",
    });
    expect(await budget.status("alice")).toMatchObject({
      remainingRequests: 19,
      remainingTasks: 0,
    });
    const ledger = await repo.getSetting<Record<string, unknown>>(
      "platform-trial:budget:v1",
    );
    expect(ledger).not.toHaveProperty("lease");
    expect(ledger?.leases).toEqual([
      { taskId: "existing", expiresAt: time.getTime() + 120000 },
      { taskId: "new", expiresAt: time.getTime() + 300000 },
    ]);
    expect(ledger?.requests).toBe(8);
  });

  it("preserves running slots and rolling request counts over UTC midnight", async () => {
    const repo = new MemoryRepository();
    let time = new Date("2026-11-30T23:59:59Z");
    const budget = new TrialBudget(
      repo,
      { ...limits, maxConcurrent: 2, requestsPerMinute: 2 },
      () => time,
    );
    await budget.admit("alice", "first");
    await budget.syncRemaining(2);
    await budget.consume("first");
    await budget.consume("second");
    time = new Date("2026-12-01T00:00:01Z");
    expect(await budget.status("alice")).toMatchObject({
      remainingRequests: 45,
      remainingTasks: 1,
    });
    await expect(budget.consume("third")).rejects.toMatchObject({
      code: "TRIAL_RATE_LIMIT",
    });
    time = new Date("2026-12-01T00:01:01Z");
    await expect(budget.consume("third")).rejects.toMatchObject({
      code: "TRIAL_BUSY",
    });
    await budget.consume("first");
    await budget.release("second");
    await budget.consume("third");
    expect(await budget.status("alice")).toMatchObject({
      remainingRequests: 43,
      remainingTasks: 1,
    });
  });

  it("applies the smaller administrator and provider allowances without stale refunds", async () => {
    const repo = new MemoryRepository();
    const budget = new TrialBudget(repo, { ...limits, dailyRequests: 100 });
    await budget.syncRemaining(3);
    await budget.consume("task");
    await budget.syncRemaining(3);
    expect(await budget.status()).toMatchObject({ remainingRequests: 2 });
    await budget.syncRemaining(1);
    expect(await budget.status()).toMatchObject({ remainingRequests: 1 });
    await budget.consume("task");
    await expect(budget.consume("task")).rejects.toMatchObject({
      code: "TRIAL_QUOTA_EXHAUSTED",
    });
    const adminLimited = new TrialBudget(new MemoryRepository(), {
      ...limits,
      dailyRequests: 2,
    });
    await adminLimited.syncRemaining(50);
    expect(await adminLimited.status()).toMatchObject({ remainingRequests: 2 });
  });

  it("calculates the retry time after a lower minute limit takes effect", async () => {
    const repo = new MemoryRepository();
    let time = new Date("2026-11-30T12:00:00Z");
    const original = new TrialBudget(repo, limits, () => time);
    await original.consume("task");
    time = new Date("2026-11-30T12:00:10Z");
    await original.consume("task");
    time = new Date("2026-11-30T12:00:20Z");
    await original.consume("task");
    const reduced = new TrialBudget(
      repo,
      { ...limits, requestsPerMinute: 1 },
      () => time,
    );
    await expect(reduced.consume("task")).rejects.toMatchObject({
      code: "TRIAL_RATE_LIMIT",
      resetAt: "2026-11-30T12:01:21.000Z",
    });
    time = new Date("2026-11-30T12:01:21Z");
    await reduced.consume("task");
  });

  it("treats a negative provider allowance as exhausted and resets on a new day", async () => {
    const repo = new MemoryRepository();
    let time = new Date("2026-11-30T23:59:00Z");
    const budget = new TrialBudget(repo, limits, () => time);
    await budget.syncRemaining(-2);
    expect(await budget.status()).toMatchObject({ remainingRequests: 0 });
    await expect(budget.consume("task")).rejects.toMatchObject({
      code: "TRIAL_QUOTA_EXHAUSTED",
    });
    time = new Date("2026-12-01T00:00:00Z");
    await budget.syncRemaining(50);
    expect(await budget.status()).toMatchObject({ remainingRequests: 45 });
    await budget.consume("task");
  });
});
