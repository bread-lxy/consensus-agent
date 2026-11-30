import { describe, expect, it } from "vitest";
import { TrialBudget } from "../src/trial-budget.js";
import { MemoryRepository } from "./domain-fixtures.js";

describe("durable platform trial budget", () => {
  it("counts actual requests atomically across clients and restarts, including retries", async () => {
    const repo = new MemoryRepository();
    const a = new TrialBudget(repo, 3);
    const b = new TrialBudget(repo, 3);
    const attempts = await Promise.allSettled([
      a.consume("task"),
      b.consume("task"),
      a.consume("task"),
      b.consume("task"),
    ]);
    expect(attempts.filter((item) => item.status === "fulfilled")).toHaveLength(
      3,
    );
    expect(await new TrialBudget(repo, 3).status()).toMatchObject({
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
    const budget = new TrialBudget(repo, 45, 1, () => time);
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
    const budget = new TrialBudget(new MemoryRepository(), 45);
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
    const budget = new TrialBudget(repo, 45, 1, () => time);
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
});
