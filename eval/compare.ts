import { digest, group, jobId, type Job } from "./suite.js";
import { parts, type Grade, type Part } from "./grading.js";

export type Grades = Record<string, Grade>;
export const key = (job: Job, part: Part) => jobId(job) + "-" + part;
export const mean = (xs: number[]) => xs.reduce((sum, x) => sum + x, 0) / xs.length;

export function score(g: Grade, dimension: "A" | "B" | "C") {
  const values = Object.entries(g.items).filter(([k]) => k.startsWith(dimension));
  if (!values.length) throw new Error("评分维度缺失 " + dimension);
  return mean(values.map(([, v]) => Number(v.pass)));
}

// 每次抽取整个事件的两版结果，维持原来的四类比例。变式与长任务不能扩大样本量。
export function paired(rows: { group: number; a: number; b: number }[], seed: string) {
  const groups = [0, 1, 2, 3].map(g => rows.filter(r => r.group === g));
  let state = parseInt(digest(seed).slice(0, 8), 16);
  const random = () => (state = (Math.imul(1664525, state) + 1013904223) >>> 0) / 2 ** 32;
  const deltas = rows.map(r => r.b - r.a);
  const samples = Array.from({ length: 10000 }, () => {
    let sum = 0;
    for (const stratum of groups) for (let i = 0; i < stratum.length; i++) {
      const r = stratum[Math.floor(random() * stratum.length)];
      sum += r.b - r.a;
    }
    return sum / rows.length;
  }).sort((x, y) => x - y);
  return { n: rows.length, a: mean(rows.map(r => r.a)), b: mean(rows.map(r => r.b)), delta: mean(deltas),
    interval95: [samples[249], samples[9749]], wins: deltas.filter(x => x > 0).length,
    ties: deltas.filter(x => x === 0).length, losses: deltas.filter(x => x < 0).length };
}

export function compare(jobs: Job[], a: Grades, b: Grades, seed: string) {
  const events = jobs.filter(j => j.kind === "short");
  const byDimension = (dimension: "A" | "B") => paired(events.map(job => ({
    group: group(job.card), a: score(a[key(job, "answer")], dimension), b: score(b[key(job, "answer")], dimension),
  })), seed);
  const breakdown = (all: Grades) => {
    let claims = 0, supported = 0, falsePositives = 0, missed = 0, positive = 0;
    let references = 0, unsupportedConsensus = 0, missedConsensus = 0;
    const items: Record<string, { passed: number; total: number }> = {};
    for (const job of events) {
      const g = all[key(job, "answer")];
      claims += g.claims.total;
      supported += g.claims.supported;
      if (job.card.target.reference) {
        references++;
        if (!g.assertsConsensus || !g.items.B1.pass) missedConsensus++;
      } else if (g.assertsConsensus) unsupportedConsensus++;
      if (job.card.target.alternative) {
        positive++;
        if (!g.assertsAlternative || !g.items.B4.pass) missed++;
      } else if (g.assertsAlternative) falsePositives++;
      for (const [id, item] of Object.entries(g.items)) {
        const row = items[id] ??= { passed: 0, total: 0 };
        row.total++;
        if (item.pass) row.passed++;
      }
    }
    return { items, supported, claims, unsupportedConsensus, missedConsensus, references, falsePositives, negatives: events.length - positive, missed, positive };
  };
  const details = jobs.flatMap(j => parts(j).map(part => {
    const id = key(j, part);
    const summarize = (g: Grade) => ({
      ...(part === "answer" ? { A: score(g, "A"), B: score(g, "B") } : { C: score(g, "C") }),
      ...(j.kind === "variant" && { change: g.items.change.pass, stable: g.items.stable.pass }),
      errors: g.errors.map(e => e.kind), review: g.review, failed: Object.keys(g.items).filter(k => !g.items[k].pass),
    });
    return { id, task: j.card.task, sector: j.card.sector, region: j.card.region, group: group(j.card),
      guided: j.card.guided, kind: j.kind, variant: j.kind === "variant" ? events.find(e => e.card.id === j.card.id)?.card.variant?.kind : undefined,
      a: summarize(a[id]), b: summarize(b[id]) };
  }));
  const blocks = details.filter(row => row.kind !== "live" && (row.b.errors.length > 0 || row.b.review));
  return { A: byDimension("A"), B: byDimension("B"), a: breakdown(a), b: breakdown(b),
    unresolvedOrSevere: blocks.map(r => r.id), details };
}

export function sample(jobs: Job[], seed: string) {
  const events = jobs.filter(j => j.kind === "short");
  const sampled = [0, 1, 2, 3].map(g => events.filter(j => group(j.card) === g)).flatMap(stratum =>
    stratum.sort((a, b) => digest([seed, a.card.id]).localeCompare(digest([seed, b.card.id]))).slice(0, 2));
  return [...sampled, ...jobs.filter(j => j.kind === "fixed" || j.kind === "live")];
}
