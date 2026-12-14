import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import type { Pool } from "pg";
import type { EvaluationSpec, EvaluationSuite } from "@consensus/web-contracts";
import { WebError } from "../web/errors.js";
import { digest, jobs, jobId, limit, suite, validate, type Job } from "./suite.js";
import { parts, type Part } from "./grading.js";

const fullHash = "cf9fe99838e9837589a8518a42db674bd87b780f209d8277ef278f9b2cce2151";

function decode(payload: Buffer) {
  const contents = gunzipSync(payload, { maxOutputLength: 256_000 });
  if (createHash("sha256").update(contents).digest("hex") !== fullHash) throw new Error("完整评测集校验失败");
  return validate(JSON.parse(contents.toString("utf8")), true);
}

export async function seedSuite(pool: Pool, encoded?: string) {
  if (!encoded) return;
  const payload = Buffer.from(encoded, "base64");
  decode(payload);
  await pool.query("INSERT INTO web_evaluation_suites(digest,payload) VALUES($1,$2) ON CONFLICT DO NOTHING", [fullHash, payload]);
}

const extension = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
function fingerprint(paths: string[]) {
  return digest(paths.sort().map(path => [path, readFileSync(new URL(path, import.meta.url), "utf8").replaceAll("\r\n", "\n")]));
}
const agent = fingerprint(["../../.pi/SYSTEM.md", "../web/discussion" + extension,
  ...["research", "sessions", "models", "extensions"].flatMap(dir =>
    readdirSync(new URL("../" + dir + "/", import.meta.url), { recursive: true, encoding: "utf8" })
      .filter(name => name.endsWith(extension)).map(name => "../" + dir + "/" + name.replaceAll("\\", "/")))]);
const rubric = fingerprint(["research", "grading", "suite", "compare", "session-store"].map(name => name + extension));

export type Step = { job: Job; arm: number; part?: Part };
export function schedule(tasks: Job[], arms: number): Step[] {
  return tasks.flatMap(job => Array.from({ length: arms }, (_, arm) => [
    { job, arm }, ...parts(job).map(part => ({ job, arm, part })),
  ]).flat());
}

export class EvaluationCatalog {
  private readonly dev = jobs(suite("", false)).filter(j => j.kind === "short");
  private full?: Job[];
  constructor(private readonly pool: Pool) {}
  async load() {
    if (!this.full) {
      const row = (await this.pool.query("SELECT payload FROM web_evaluation_suites WHERE digest=$1", [fullHash])).rows[0];
      if (row) this.full = jobs(decode(row.payload));
    }
    return !!this.full;
  }
  select(suite: EvaluationSuite, live: boolean) {
    if (suite === "quick") return this.dev.filter(j => ["d01", "d02"].includes(j.card.id));
    if (suite === "development") return this.dev;
    if (!this.full) throw new WebError("EVALUATION_UNAVAILABLE", "完整评测集暂时不可用。", 503);
    return this.full.filter(j => live || j.kind !== "live");
  }
  describe(suite: EvaluationSuite, live: boolean, arms: number) {
    const tasks = this.select(suite, live);
    const budget = arms * tasks.reduce((sum, job) => sum + limit(job) + parts(job).length, 0);
    const steps = schedule(tasks, arms).length;
    if (!steps || !budget || budget > 200) throw new WebError("INVALID_BUDGET", "评测规模超出限制。");
    return { dataset: digest(tasks), agent, rubric, budget, steps };
  }
  check(spec: EvaluationSpec) {
    const now = this.describe(spec.suite, spec.live, spec.models.length);
    if (spec.agent !== agent || spec.rubric !== rubric || spec.dataset !== now.dataset || spec.budget !== now.budget) {
      throw new WebError("EVALUATION_CHANGED", "研究程序或评测规则已更新。已保存原记录，请新建评测。", 409);
    }
  }
}

export function label(step: Step) {
  const stage = step.part === "report" ? "评审报告" : step.part ? "评审回答" : "研究";
  return (step.arm ? "B" : "A") + " · " + jobId(step.job).split("-")[0].toUpperCase() + " · " + stage;
}
