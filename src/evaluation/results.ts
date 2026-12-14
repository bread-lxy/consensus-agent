import { z } from "zod";
import type { EvaluationItem, EvaluationResult, EvaluationReview, EvaluationSpec } from "@consensus/web-contracts";
import { WebError } from "../web/errors.js";
import { compare, key, type Grades } from "./compare.js";
import { delivered, parseGrade, parts, visible, type Grade } from "./grading.js";
import { jobId } from "./suite.js";
import type { EvaluationStore, Row } from "./store.js";
import type { AnswerArchive } from "./archive.js";
import type { EvaluationCatalog } from "./catalog.js";

type Subject = { row: Row; arm: number };
type Mark = { item: string; grade: Grade; review?: EvaluationReview };

export function compatible(a: EvaluationSpec, b: EvaluationSpec) {
  if (a.dataset !== b.dataset || a.rubric !== b.rubric || a.judge.fingerprint !== b.judge.fingerprint || a.search !== b.search) {
    throw new WebError("EVALUATION_MISMATCH", "请选择题目、评测规则、搜索方式和评审模型一致的已完成结果。", 409);
  }
}

export class EvaluationResults {
  constructor(private store: EvaluationStore, private catalog: EvaluationCatalog, private archive: AnswerArchive) {}

  async subject(owner: string, ref: string): Promise<Subject> {
    const [id, index] = z.tuple([z.uuid(), z.enum(["0", "1"])]).parse(ref.split("."));
    const row = await this.store.get(owner, id), arm = Number(index);
    if (!row.spec.models[arm] || row.state !== "completed") throw new WebError("EVALUATION_INCOMPLETE", "请选择已完成的评测。", 409);
    return { row, arm };
  }

  private async marks({ row, arm }: Subject, item?: string) {
    return (await this.store.pool.query<Mark>(`SELECT o.item,o.grade,
      (SELECT jsonb_build_object('grade',v.grade,'revision',v.revision,'reason',v.reason)
       FROM web_evaluation_reviews v WHERE v.run_id=o.run_id AND v.arm=o.arm AND v.item=o.item
       ORDER BY v.revision DESC LIMIT 1) AS review
      FROM web_evaluation_outputs o WHERE run_id=$1 AND arm=$2 AND grade IS NOT NULL AND ($3::text IS NULL OR item=$3)`,
      [row.id, arm, item ?? null])).rows;
  }

  async result(owner: string, ref: string, baseline: string, adjusted: boolean): Promise<EvaluationResult> {
    const b = await this.subject(owner, ref), single = !baseline || baseline === ref;
    const a = single ? b : await this.subject(owner, baseline);
    const left = a.row.spec, right = b.row.spec;
    compatible(left, right);
    await this.catalog.load();
    const tasks = this.catalog.select(right.suite, right.live);
    const changedModel = left.models[a.arm].fingerprint !== right.models[b.arm].fingerprint;
    const changedAgent = left.agent !== right.agent;
    const current = await this.marks(b), previous = single ? current : await this.marks(a);
    const marks = (rows: Mark[]): Grades => Object.fromEntries(rows.map(r => [r.item, adjusted && r.review ? r.review.grade : r.grade]));
    const reviewed = new Set([...current, ...previous].filter(r => r.review).map(r => r.item));
    const result = compare(tasks, marks(previous), marks(current), right.dataset);
    const questions = new Map(tasks.flatMap(j => parts(j).map(p => [key(j, p), j.card.question] as const)));
    return { ...result, reviews: reviewed.size,
      changes: single ? "single" : changedAgent ? changedModel ? "both" : "agent" : changedModel ? "model" : "repeat",
      details: result.details.map(row => ({ ...row, question: questions.get(row.id)!, reviewed: reviewed.has(row.id) })) };
  }

  async item(owner: string, ref: string, item: string, correction?: EvaluationReview): Promise<EvaluationItem> {
    const subject = await this.subject(owner, ref);
    const { row, arm } = subject;
    await this.catalog.load();
    const job = this.catalog.select(row.spec.suite, row.spec.live).find(j => parts(j).some(p => key(j,p) === item));
    if (!job) throw new WebError("ITEM_NOT_FOUND", "未找到本题。", 404);
    const part = parts(job).find(p => key(job,p) === item)!;
    const answer = await this.archive.read(owner, row.id, arm, jobId(job));
    const response = visible(answer, part), [mark] = await this.marks(subject, item);
    const valid = delivered(answer, part);
    if (correction) {
      if (!valid) throw new WebError("MISSING_OUTPUT", "未交付的回答无法改分。");
      try { parseGrade(correction.grade, Object.keys(mark.grade.items)); }
      catch { throw new WebError("INVALID_GRADE", "请核对评分项和引用数量。引用通过时，所有关键事实都需要有来源支持。"); }
      if ((mark.review?.revision ?? 0) !== correction.revision) throw stale();
      const revision = correction.revision + 1;
      const saved = await this.store.pool.query(`INSERT INTO web_evaluation_reviews(run_id,arm,item,revision,reason,grade)
        VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`, [row.id, arm, item, revision, correction.reason, correction.grade]);
      if (!saved.rowCount) throw stale();
      mark.review = { ...correction, revision };
    }
    return { question: job.card.question, cutoff: job.card.cutoff, grade: mark.grade, review: mark.review ?? undefined, delivered: valid,
      evidence: response.evidence, tools: response.tools.map(({ name, status }) => ({ name, status })),
      turns: response.turns.map(({ phase, valid, prompt, pending, messages, report }) => ({
        phase, valid, prompt, summary: pending?.summary, messages, report,
        options: pending?.options.map(o => o.label + " · " + o.description + " " + o.evidenceIds.join(" ")) ?? [],
      })) };
  }
}
const stale = () => new WebError("REVIEW_CONFLICT", "该题已有更新，请重新打开后复核。", 409);
