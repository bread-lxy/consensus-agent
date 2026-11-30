import type { Repository } from "./db/repository.js";
import { ModelAccessError } from "./model-errors.js";

interface DailyLedger {
  date: string;
  requests: number;
  recentRequests?: number[];
  accounts: Record<string, number>;
  upstreamRemaining?: number;
  upstreamResetAt?: string;
  leases?: { taskId: string; expiresAt: number }[];
  // Read the previous single-slot format during upgrades without losing its lease.
  lease?: { taskId: string; expiresAt: number };
}
const ledgerKey = "platform-trial:budget:v1";

export interface TrialBudgetOptions {
  dailyRequests: number;
  dailyTasks: number;
  maxConcurrent: number;
  requestsPerMinute: number;
}

/** One database lock serializes admissions and actual requests across server instances. */
export class TrialBudget {
  constructor(
    private readonly repo: Pick<
      Repository,
      "getSetting" | "setSetting" | "withLock"
    >,
    private readonly options: TrialBudgetOptions,
    private readonly now = () => new Date(),
  ) {}

  private async ledger() {
    const now = this.now();
    const date = now.toISOString().slice(0, 10);
    const existing = await this.repo.getSetting<DailyLedger>(ledgerKey);
    const ledger: DailyLedger =
      existing?.date === date
        ? existing
        : {
            date,
            requests: 0,
            accounts: {},
            leases: existing?.leases,
            lease: existing?.lease,
            recentRequests: existing?.recentRequests,
          };
    const leases = ledger.leases ?? [];
    const legacyLease = ledger.lease;
    if (legacyLease) {
      const current = leases.find(
        ({ taskId }) => taskId === legacyLease.taskId,
      );
      if (current)
        current.expiresAt = Math.max(current.expiresAt, legacyLease.expiresAt);
      else leases.push(legacyLease);
      delete ledger.lease;
    }
    return {
      ...ledger,
      leases: leases.filter(({ expiresAt }) => expiresAt > now.getTime()),
    };
  }

  private resetAt(ledger: DailyLedger) {
    return (
      ledger.upstreamResetAt ??
      new Date(Date.parse(`${ledger.date}T00:00:00Z`) + 86400000).toISOString()
    );
  }

  private remaining(ledger: DailyLedger) {
    return Math.max(
      0,
      Math.min(
        this.options.dailyRequests - ledger.requests,
        ledger.upstreamRemaining ?? Infinity,
      ),
    );
  }

  async status(ownerId?: string) {
    const ledger = await this.ledger();
    return {
      remainingRequests: this.remaining(ledger),
      remainingTasks: ownerId
        ? Math.max(0, this.options.dailyTasks - (ledger.accounts[ownerId] ?? 0))
        : this.options.dailyTasks,
      resetAt: this.resetAt(ledger),
    };
  }

  async admit(ownerId: string, taskId: string) {
    await this.repo.withLock(ledgerKey, async () => {
      if (await this.repo.getSetting(`platform-trial:task:${taskId}`)) return;
      const ledger = await this.ledger();
      if (!this.remaining(ledger)) this.exhausted(ledger);
      if ((ledger.accounts[ownerId] ?? 0) >= this.options.dailyTasks)
        throw new ModelAccessError(
          "今天的免费研究次数已用完。可以接入自己的模型，或等待额度恢复。",
          "TRIAL_ACCOUNT_LIMIT",
          429,
          this.resetAt(ledger),
        );
      ledger.accounts[ownerId] = (ledger.accounts[ownerId] ?? 0) + 1;
      // Write the debit first: a process crash must never create an uncounted admission.
      await this.repo.setSetting(ledgerKey, ledger);
      await this.repo.setSetting(`platform-trial:task:${taskId}`, {
        ownerId,
        admittedAt: this.now().toISOString(),
      });
    });
  }

  private exhausted(ledger: DailyLedger): never {
    throw new ModelAccessError(
      "平台免费模型的今日调用额度已用完，研究记录已保存。可以选择自己的模型继续，或等待额度恢复。",
      "TRIAL_QUOTA_EXHAUSTED",
      429,
      this.resetAt(ledger),
    );
  }

  async consume(taskId: string) {
    await this.repo.withLock(ledgerKey, async () => {
      const ledger = await this.ledger();
      if (!this.remaining(ledger)) this.exhausted(ledger);
      const now = this.now().getTime();
      ledger.recentRequests = (ledger.recentRequests ?? [])
        .filter((time) => time > now - 60000)
        .sort((a, b) => a - b);
      if (ledger.recentRequests.length >= this.options.requestsPerMinute)
        throw new ModelAccessError(
          "平台免费模型达到每分钟调用上限，任务将在额度恢复后继续。",
          "TRIAL_RATE_LIMIT",
          429,
          new Date(
            (ledger.recentRequests.at(-this.options.requestsPerMinute) ?? now) +
              61000,
          ).toISOString(),
        );
      const leases = ledger.leases;
      const current = leases.find((lease) => lease.taskId === taskId);
      if (!current && leases.length >= this.options.maxConcurrent)
        throw new ModelAccessError(
          "平台免费研究已达到管理员设置的并发数量，当前任务已保存并等待空闲。",
          "TRIAL_BUSY",
          429,
          new Date(now + 60000).toISOString(),
        );
      // Renew an existing task's slot even when the administrator lowers the limit.
      if (current) current.expiresAt = now + 5 * 60000;
      else leases.push({ taskId, expiresAt: now + 5 * 60000 });
      ledger.requests += 1;
      ledger.recentRequests.push(now);
      if (ledger.upstreamRemaining !== undefined)
        ledger.upstreamRemaining = Math.max(0, ledger.upstreamRemaining - 1);
      await this.repo.setSetting(ledgerKey, ledger);
    });
  }

  async release(taskId: string) {
    await this.repo.withLock(ledgerKey, async () => {
      const ledger = await this.ledger();
      const leases = ledger.leases.filter((lease) => lease.taskId !== taskId);
      if (leases.length !== ledger.leases.length) {
        ledger.leases = leases;
        await this.repo.setSetting(ledgerKey, ledger);
      }
    });
  }

  async syncRemaining(remaining: number, resetAt?: string) {
    if (!Number.isFinite(remaining)) return;
    await this.repo.withLock(ledgerKey, async () => {
      const ledger = await this.ledger();
      // Provider responses can arrive after newer local debits or out of order.
      // A same-day refresh may reduce the allowance, but cannot refund calls.
      ledger.upstreamRemaining = Math.min(
        ledger.upstreamRemaining ?? Infinity,
        Math.max(0, Math.floor(remaining)),
      );
      if (resetAt && Number.isFinite(Date.parse(resetAt)))
        ledger.upstreamResetAt = resetAt;
      await this.repo.setSetting(ledgerKey, ledger);
    });
  }
}
