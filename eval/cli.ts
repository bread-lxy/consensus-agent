import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import type { ResolvedConnection } from "../src/models/types.js";
import { answer, answerId, arms, evidence, gradeId, report, type Arm } from "./review.js";
import { delivered, judge, missing, parts, rules } from "../src/evaluation/grading.js";
import { fingerprint, maxRequests, Study } from "./study.js";
import { digest, jobId, jobs, suite, limit, type Job } from "../src/evaluation/suite.js";

const { positionals, values } = parseArgs({ allowPositionals: true, options: {
  suite: { type: "string", default: "dev" }, study: { type: "string" }, arm: { type: "string" },
  live: { type: "boolean" }, review: { type: "string" }, only: { type: "string" },
} });
const command = z.enum(["check", "run", "grade", "compare"]).parse(positionals[0]);
const sealed = z.enum(["dev", "sealed"]).parse(values.suite) === "sealed";
const home = resolve(process.env.EVAL_HOME ?? (process.platform === "win32"
  ? "D:/AgentData/consensus-agent/evaluation" : join(homedir(), ".consensus-evaluation")));
const cards = suite(home, sealed);
if (sealed && values.only) throw new Error("封存评测禁止挑选部分事件");
const tasks = jobs(cards.filter(c => !values.only || c.id === values.only));
if (!tasks.length) throw new Error("未找到指定题号");
const base = (job: Job) => tasks.find(j => j.card.id === job.card.id && j.kind === "short")!;

function model(role: "AGENT" | "JUDGE", study: Study): ResolvedConnection {
  const env = (name: string) => process.env["EVAL_" + role + "_" + name]?.trim();
  const modelId = env("MODEL"), apiKey = env("API_KEY"), baseUrl = env("BASE_URL");
  if (!modelId || !apiKey || !baseUrl) throw new Error("缺少 EVAL_" + role + "_{MODEL,API_KEY,BASE_URL}");
  const url = new URL(baseUrl);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new Error("模型地址须为无凭据的 HTTPS 基址");
  const api = z.enum(["openai-completions", "openai-responses", "anthropic-messages"]).parse(env("API") ?? "openai-completions");
  const profile = { source: "manual" as const, input: ["text" as const], reasoning: false, contextWindow: 128000, maxTokens: 4096, pricing: null };
  const id = randomUUID();
  study.bind(role, JSON.stringify({ api, modelId, endpoint: digest(baseUrl), profile }));
  return { apiKey, source: "personal", connection: { ownerId: randomUUID(), id, name: modelId, modelId,
    source: "custom", providerId: "custom-" + id, api, baseUrl, profile, fullUrl: false, enabled: true } };
}

async function run(study: Study, arm: Arm) {
  const actor = model("AGENT", study);
  const { research } = await import("../src/evaluation/research.js");
  study.bind(arm + "-product", fingerprint(true));
  for (const job of tasks) {
    if (job.kind === "live") {
      if (!values.live || !process.env.EVAL_SEARXNG_URL) {
        console.log("已保存受控题。联网观察需要 --live 和 EVAL_SEARXNG_URL。");
        continue;
      }
      study.bind("search", digest(process.env.EVAL_SEARXNG_URL));
    }
    const result = await study.record(answerId(job, arm), meter =>
      research(job, actor, meter, undefined, process.env.EVAL_SEARXNG_URL));
    console.log(jobId(job), result.turns.at(-1)?.valid ? "已交付" : "未交付", study.requests);
  }
}

async function grade(study: Study, arm: Arm) {
  const assessor = model("JUDGE", study);
  for (const job of tasks) {
    if (job.kind === "live" && !study.read(answerId(job, arm))) continue;
    const result = answer(study, job, arm);
    for (const part of parts(job)) {
      const id = gradeId(job, arm, part);
      await study.record(id, async meter => delivered(result, part)
        ? judge(evidence(study, job, arm, part, base), assessor, meter)
        : missing(Object.keys(rules(job, part, base(job)))));
      console.log(id, study.requests);
    }
  }
}

if (positionals.length !== 1 || (values.review && command !== "compare") || (values.live && command !== "run")) {
  throw new Error("请检查命令和可选参数");
}
const estimated = 2 * tasks.reduce((n, job) => n + limit(job) + parts(job).length, 0);
if (estimated > maxRequests) throw new Error("计划请求数超过共享额度");
if (command === "check") {
  console.log({ suite: values.suite, events: tasks.filter(j => j.kind === "short").length,
    jobs: tasks.length, estimated, maxRequests, digest: digest(tasks) });
} else {
  const name = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,79}$/i).parse(values.study);
  const study = new Study(join(home, "runs", name));
  await study.exclusive(async () => {
    study.bind("suite", digest(tasks));
    study.bind("evaluation", fingerprint(false));
    if (command === "compare") return console.log(report(study, tasks, values.review));
    const arm = z.enum(arms).parse(values.arm);
    if (command === "run") await run(study, arm);
    else await grade(study, arm);
  });
}
