import type { Repository } from "./db/repository.js";
import { ModelAccessError } from "./model-errors.js";

interface DailyLedger {
  date: string;
  requests: number;
  recentRequests?: number[];
  accounts: Record<string, number>;
  upstreamRemaining?: number;
  upstreamResetAt?: string;
  lease?: { taskId: string; expiresAt: number };
}
const ledgerKey = "platform-trial:budget:v1";

/** One database lock serializes admissions and actual requests across server instances. */
export class TrialBudget {
  constructor(
    private readonly repo: Pick<
      Repository,
      "getSetting" | "setSetting" | "withLock"
    >,
    private readonly dailyRequests = 45,
    private readonly dailyTasks = 1,
    private readonly now = () => new Date(),
  ) {}

  private async ledger(): Promise<DailyLedger> {
    const date = this.now().toISOString().slice(0, 10);
    const existing = await this.repo.getSetting<DailyLedger>(ledgerKey);
    return existing?.date === date
      ? existing
      : {
          date,
          requests: 0,
          accounts: {},
          lease: existing?.lease,
          recentRequests: existing?.recentRequests,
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
        this.dailyRequests - ledger.requests,
        ledger.upstreamRemaining ?? Infinity,
      ),
    );
  }

  async status(ownerId?: string) {
    const ledger = await this.ledger();
    return {
      remainingRequests: this.remaining(ledger),
      remainingTasks: ownerId
        ? Math.max(0, this.dailyTasks - (ledger.accounts[ownerId] ?? 0))
        : this.dailyTasks,
      resetAt: this.resetAt(ledger),
    };
  }

  async admit(ownerId: string, taskId: string) {
    await this.repo.withLock(ledgerKey, async () => {
      if (await this.repo.getSetting(`platform-trial:task:${taskId}`)) return;
      const ledger = await this.ledger();
      if (!this.remaining(ledger)) this.exhausted(ledger);
      if ((ledger.accounts[ownerId] ?? 0) >= this.dailyTasks)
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
      ledger.recentRequests = (ledger.recentRequests ?? []).filter(
        (time) => time > now - 60000,
      );
      if (ledger.recentRequests.length >= 18)
        throw new ModelAccessError(
          "平台免费模型达到每分钟调用上限，任务将在额度恢复后继续。",
          "TRIAL_RATE_LIMIT",
          429,
          new Date(ledger.recentRequests[0]! + 61000).toISOString(),
        );
      if (
        ledger.lease &&
        ledger.lease.taskId !== taskId &&
        ledger.lease.expiresAt > now
      )
        throw new ModelAccessError(
          "平台免费模型正在处理另一项研究，当前任务已保存并等待空闲。",
          "TRIAL_BUSY",
          429,
          new Date(now + 60000).toISOString(),
        );
      ledger.lease = { taskId, expiresAt: now + 5 * 60000 };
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
      if (ledger.lease?.taskId === taskId) {
        delete ledger.lease;
        await this.repo.setSetting(ledgerKey, ledger);
      }
    });
  }

  async syncRemaining(remaining: number, resetAt?: string) {
    if (!Number.isFinite(remaining) || remaining < 0) return;
    await this.repo.withLock(ledgerKey, async () => {
      const ledger = await this.ledger();
      ledger.upstreamRemaining = Math.floor(remaining);
      if (resetAt && Number.isFinite(Date.parse(resetAt)))
        ledger.upstreamResetAt = resetAt;
      await this.repo.setSetting(ledgerKey, ledger);
    });
  }
}
