import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Meter } from "../src/evaluation/research.js";
import { digest } from "../src/evaluation/suite.js";

export const maxRequests = 200;
type Attempt = {
  key: string; started: string; finished?: string; ok?: boolean; requests: number; usageEvents: number;
  input: number; output: number; cacheRead: number; cacheWrite: number;
};
type State = { seed: string; bindings: Record<string, string>; attempts: Attempt[] };

export function fingerprint(research: boolean) {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const sources = (dir: string) => readdirSync(join(root, dir), { recursive: true, encoding: "utf8" })
    .filter(f => f.endsWith(".ts")).map(f => join(dir, f).replaceAll("\\", "/"));
  const files = research ? [".pi/SYSTEM.md", ...sources("src")]
    : [...sources("eval"), ...sources("src/evaluation"), ...sources("packages/web-contracts/src"), "test/fixtures/session-store.ts", "pnpm-lock.yaml"];
  return digest(files.sort().map(f => [f, readFileSync(join(root, f), "utf8").replaceAll("\r\n", "\n")]));
}

export class Study {
  private state!: State;
  constructor(readonly dir: string) {}
  get seed() { return this.state.seed; }
  get requests() { return this.state.attempts.reduce((n, a) => n + a.requests, 0); }
  get summary() {
    const totals = Object.fromEntries(["a-research", "b-research", "a-judge", "b-judge"].map(role => {
      const runs = this.state.attempts.filter(a => a.key.startsWith(role + "-"));
      const sum = (k: "requests" | "input" | "output" | "cacheRead" | "cacheWrite" | "usageEvents") =>
        runs.reduce((n, a) => n + a[k], 0);
      return [role, { requests: sum("requests"), input: sum("input"), output: sum("output"),
        cacheRead: sum("cacheRead"), cacheWrite: sum("cacheWrite"), usageEvents: sum("usageEvents"),
        interrupted: runs.filter(a => !a.ok).length }];
    }));
    return { bindings: this.state.bindings, attempts: this.state.attempts, requests: this.requests, maxRequests, totals };
  }

  async exclusive<T>(work: () => Promise<T>) {
    mkdirSync(this.dir, { recursive: true });
    const lock = join(this.dir, "worker.lock");
    try { writeFileSync(lock, String(process.pid), { flag: "wx" }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const pid = Number(readFileSync(lock, "utf8"));
      if (!Number.isSafeInteger(pid) || pid <= 0) throw error;
      try { process.kill(pid, 0); }
      catch (probe) {
        if ((probe as NodeJS.ErrnoException).code === "ESRCH") {
          throw new Error("上次进程异常结束。请核对 worker.lock 中的进程号，确认进程已退出后移除该文件。");
        }
      }
      throw error;
    }
    try {
      this.state = this.read<State>("state") ?? { seed: randomUUID(), bindings: {}, attempts: [] };
      this.save("state", this.state);
      return await work();
    } finally { unlinkSync(lock); }
  }

  read<T>(id: string) {
    const file = join(this.dir, id + ".json");
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as T : undefined;
  }

  save(id: string, data: unknown) {
    const file = join(this.dir, id + ".json");
    writeFileSync(file + ".tmp", JSON.stringify(data, null, 2) + "\n", { flush: true });
    renameSync(file + ".tmp", file);
  }

  bind(key: string, identity: string) {
    const before = this.state.bindings[key];
    if (before && before !== identity) throw new Error("实验配置已变更，请核对版本或新建实验 " + key);
    this.state.bindings[key] = identity;
    this.save("state", this.state);
  }

  // 每次发送 HTTP 请求前同步写入。进程异常结束时，已预留的次数仍然有效。
  async record<T>(key: string, run: (meter: Meter) => Promise<T>): Promise<T> {
    const previous = this.read<T>(key);
    if (previous !== undefined) return previous;
    if (this.requests >= maxRequests) throw new Error("共享额度已用完，实验保持暂停");
    const attempt: Attempt = { key, started: new Date().toISOString(), requests: 0, usageEvents: 0,
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    this.state.attempts.push(attempt);
    let exhausted = false;
    try {
      const output = await run({
        reserve: async () => {
          if (this.requests >= maxRequests) {
            exhausted = true;
            throw new Error("研究和评审的共享额度已用完");
          }
          attempt.requests++;
          this.save("state", this.state);
        },
        usage: u => {
          attempt.usageEvents++;
          for (const field of ["input", "output", "cacheRead", "cacheWrite"] as const) attempt[field] += u[field];
          this.save("state", this.state);
        },
      });
      if (exhausted) throw new Error("额度不足，未完成的题目保持暂停");
      this.save(key, output);
      attempt.ok = true;
      return output;
    } catch (error) {
      if (exhausted) throw new Error("研究和评审的共享额度已用完，未完成的题目保持暂停");
      throw error;
    } finally {
      attempt.finished = new Date().toISOString();
      this.save("state", this.state);
    }
  }
}
