import { readFileSync } from "node:fs";
import { z } from "zod";
import { compare, key, sample, type Grades } from "../src/evaluation/compare.js";
import { delivered, packet, parseGrade, parts, rules, type Part } from "../src/evaluation/grading.js";
import type { Answer } from "../src/evaluation/research.js";
import type { Study } from "./study.js";
import { digest, jobId, type Job } from "../src/evaluation/suite.js";

export const arms = ["a", "b"] as const;
export type Arm = typeof arms[number];

export const answerId = (job: Job, arm: Arm) => arm + "-research-" + jobId(job);
export const gradeId = (job: Job, arm: Arm, part: Part) => arm + "-judge-" + key(job, part);

export function answer(study: Study, job: Job, arm: Arm) {
  const result = study.read<Answer>(answerId(job, arm));
  if (!result) throw new Error("缺少研究结果 " + answerId(job, arm));
  return result;
}

export function evidence(study: Study, job: Job, arm: Arm, part: Part, base: (job: Job) => Job) {
  return packet(job, part, answer(study, job, arm), job.kind === "variant"
    ? { job: base(job), answer: answer(study, base(job), arm) } : undefined);
}

export function report(study: Study, tasks: Job[], review?: string) {
  const base = (job: Job) => tasks.find(j => j.card.id === job.card.id && j.kind === "short")!;
  const included = tasks.filter(j => j.kind !== "live" || arms.some(a => study.read(answerId(j, a))));
  const selected = new Set(sample(included, study.seed));
  const before: Record<Arm, Grades> = { a: {}, b: {} };
  const human = review ? z.record(z.string(), z.unknown()).parse(JSON.parse(readFileSync(review, "utf8"))) : undefined;
  const after: Record<Arm, Grades> = { a: {}, b: {} };
  const sheets = [];
  const changes: string[] = [];
  const resources = { a: [] as object[], b: [] as object[] };
  for (const arm of arms) for (const job of included) {
    const result = answer(study, job, arm);
    const last = result.turns.at(-1)!;
    resources[arm].push({ job: jobId(job), status: last.status, delivered: last.valid, reason: last.reason,
      elapsedMs: Date.parse(result.finishedAt) - Date.parse(result.startedAt), ...last.used,
      failedTools: result.operations.filter(op => op.status !== "succeeded").map(op => op.toolName),
      searches: result.operations.filter(op => op.toolName === "search_web").length,
      reads: result.operations.filter(op => op.toolName === "read_source").length,
    });
  }
  for (const job of included) for (const part of parts(job)) {
    const k = key(job, part);
    const keys = Object.keys(rules(job, part, base(job)));
    for (const arm of arms) {
      const result = study.read(gradeId(job, arm, part));
      if (!result) throw new Error("缺少评审结果 " + gradeId(job, arm, part));
      after[arm][k] = before[arm][k] = parseGrade(result, keys);
    }
    if (!selected.has(job) && !arms.some(a => before[a][k].review || before[a][k].errors.length)) continue;
    for (const arm of arms) {
      const data = evidence(study, job, arm, part, base);
      const id = digest([study.seed, arm, k, data]).slice(0, 20);
      sheets.push({ id, data });
      if (!human) continue;
      const audited = parseGrade(human[id], keys);
      if (!delivered(answer(study, job, arm), part) && Object.values(audited.items).some(i => i.pass)) {
        throw new Error("未交付的题目不能改为通过 " + id);
      }
      after[arm][k] = audited;
      for (const code of keys) if (audited.items[code].pass !== before[arm][k].items[code].pass) changes.push(id + "/" + code);
    }
  }
  if (human && Object.keys(human).length !== sheets.length) throw new Error("人工记录与本次抽样不符");
  study.save("blind", sheets.sort((a, b) => a.id.localeCompare(b.id)));
  const template = Object.fromEntries(sheets.map(s => [s.id, {
    items: Object.fromEntries(Object.keys(s.data.items).map(k => [k, { pass: null, reason: "" }])),
    claims: { total: null, supported: null }, errors: [], assertsConsensus: null, assertsAlternative: null, review: "",
  }]));
  const saved = study.read<Record<string, unknown>>("review-template");
  if (!saved || Object.keys(template).some(id => !Object.hasOwn(saved, id))) study.save("review-template", template);
  const automatic = compare(included, before.a, before.b, study.seed);
  const adjusted = human && compare(included, after.a, after.b, study.seed);
  const summary = adjusted ?? automatic;
  const { bindings } = study.summary;
  const sameProduct = bindings["a-product"] === bindings["b-product"];
  const sameModel = bindings.AGENT === bindings.JUDGE;
  study.save("comparison", { sameProduct, sameModel, automatic, adjusted, changes, audited: human, resources: { ...study.summary, byTask: resources },
    live: included.some(j => j.kind === "live"), sampled: sheets.length });
  return { A: summary.A, B: summary.B, review: sheets.length, unresolved: summary.unresolvedOrSevere.length,
    human: !!human, sameProduct, sameModel, requests: study.requests, directory: study.dir };
}
