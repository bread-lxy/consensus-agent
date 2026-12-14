import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { EvaluationAction, EvaluationRun, EvaluationSpec } from "@consensus/web-contracts";
import { WebError } from "../web/errors.js";
import type { Grade } from "./grading.js";

export interface Row {
  owner_id: string; id: string; spec: EvaluationSpec; state: EvaluationRun["state"]; cursor_index: number;
  reason: string; created: Date; updated: Date; in_flight: boolean; requests: number; usage: EvaluationRun["usage"];
}
export interface Attempt { id: string; run: Row; input: number; output: number; cached: number }
export type Output = { item: string; arm: number } & ({ grade: Grade } | { bytes: Buffer | null; path: string | null });

const utc = "(now() AT TIME ZONE 'UTC')::date";
const unavailable = () => new WebError("EVALUATION_NOT_FOUND", "未找到这次评测。", 404);
const busy = () => new WebError("EVALUATION_BUSY", "已有评测在执行，请等待完成或暂停后再开始。", 409);
const history = `SELECT r.*, EXISTS(SELECT 1 FROM web_evaluation_attempts WHERE run_id=r.id AND finished IS NULL) AS in_flight,
  COALESCE((SELECT jsonb_agg(m ORDER BY m.role) FROM (
  SELECT role,sum(requests)::int requests,sum(input_tokens)::int input,sum(output_tokens)::int output,
    sum(cached_tokens)::int cached,count(*) FILTER (WHERE success=false)::int failures
  FROM web_evaluation_attempts WHERE run_id=r.id GROUP BY role) m),'[]') AS usage
  FROM web_evaluations r WHERE owner_id=$1`;

export class EvaluationStore {
  constructor(readonly pool: Pool) {}
  private async transaction<T>(task: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await task(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      if ((error as { constraint?: string }).constraint === "web_evaluations_active") throw busy();
      throw error;
    } finally { client.release(); }
  }
  async list(owner: string) {
    return (await this.pool.query<Row>(history + " ORDER BY created DESC", [owner])).rows;
  }
  async get(owner: string, id: string) {
    const row = (await this.pool.query<Row>(history + " AND id=$2", [owner, id])).rows[0];
    if (!row) throw unavailable();
    return row;
  }
  async trialMessage(owner: string, db: Pool | PoolClient = this.pool) {
    const { rows: [daily] } = await db.query(`SELECT count(*)::int AS used, bool_or(owner_id=$1) AS taken
      FROM web_evaluations WHERE trial_day=${utc}`, [owner]);
    if (daily.taken) return "本账户今天已使用快速体验。";
    if (daily.used >= 2) return "平台今天的评测体验名额已用完。";
    return "";
  }
  async insert(owner: string, spec: EvaluationSpec) {
    return this.transaction(async db => {
      if (spec.trial) {
        await db.query("SELECT pg_advisory_xact_lock(58217, 12)");
        const message = await this.trialMessage(owner, db);
        if (message) throw new WebError("EVALUATION_QUOTA", message, 429);
      }
      const id = randomUUID();
      await db.query(`INSERT INTO web_evaluations(id,owner_id,spec,state,trial_day)
        VALUES ($1,$2,$3,'queued',CASE WHEN $4 THEN ${utc} END)`, [id, owner, spec, spec.trial]);
      return id;
    });
  }

  async control(owner: string, id: string, action: EvaluationAction) {
    await this.transaction(async db => {
      const run = (await db.query<Row>("SELECT * FROM web_evaluations WHERE owner_id=$1 AND id=$2 FOR UPDATE", [owner, id])).rows[0];
      if (!run) throw unavailable();
      if (["completed", "cancelled"].includes(run.state) || (action === "resume" && run.state !== "paused")) {
        throw new WebError("EVALUATION_STATE", "评测状态已更新，请刷新记录。", 409);
      }
      if (action === "resume" && (await db.query("SELECT 1 FROM web_evaluation_attempts WHERE run_id=$1 AND finished IS NULL", [id])).rowCount) {
        throw new WebError("EVALUATION_BUSY", "正在保存当前步骤，请稍后继续。", 409);
      }
      if (action === "resume" && run.requests >= run.spec.budget) throw new WebError("EVALUATION_LIMIT", "本次请求额度已用完，请新建评测。", 409);
      const next = action === "cancel" ? "cancelled" : action === "resume" ? "queued" : "paused";
      await db.query("UPDATE web_evaluations SET state=$3,updated=now(),reason='' WHERE owner_id=$1 AND id=$2", [owner, id, next]);
    });
  }

  // 仅在此 Web 实例取得全局执行权后调用。已发出请求的步骤需要用户确认，避免自动重复付费。
  async recover() {
    await this.transaction(async db => {
      await db.query(`UPDATE web_evaluations r SET state=CASE WHEN EXISTS(
        SELECT 1 FROM web_evaluation_attempts WHERE run_id=r.id AND finished IS NULL AND requests>0)
        THEN 'paused' ELSE 'queued' END, reason='服务曾中断，已保留进度和请求计数。' WHERE state='running'`);
      await db.query("UPDATE web_evaluation_attempts SET finished=now(), success=false WHERE finished IS NULL");
    });
  }
  async claim(role: (row: Row) => string): Promise<Attempt | undefined> {
    return this.transaction(async db => {
      const run = (await db.query<Row>(`UPDATE web_evaluations SET state='running',updated=now(),reason='' WHERE id=(
        SELECT id FROM web_evaluations WHERE state='queued' ORDER BY updated LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`)).rows[0];
      if (!run) return;
      const id = randomUUID();
      await db.query("INSERT INTO web_evaluation_attempts(id,run_id,step,role) VALUES($1,$2,$3,$4)", [id, run.id, run.cursor_index, role(run)]);
      return { id, run, input: 0, output: 0, cached: 0 };
    });
  }
  async reserve({ id, run }: Attempt, limit: number) {
    const result = await this.pool.query(`WITH debit AS (
        UPDATE web_evaluations r SET requests=requests+1 WHERE r.id=$1 AND state='running'
        AND cursor_index=$2 AND requests<$3 AND (trial_day IS NULL OR trial_day=${utc})
        AND EXISTS(SELECT 1 FROM web_evaluation_attempts WHERE id=$4 AND run_id=r.id AND finished IS NULL AND requests<$5)
        RETURNING r.id)
      UPDATE web_evaluation_attempts SET requests=requests+1 FROM debit
      WHERE web_evaluation_attempts.id=$4 AND run_id=debit.id`, [run.id, run.cursor_index, run.spec.budget, id, limit]);
    if (!result.rowCount) throw new WebError("EVALUATION_LIMIT", "已暂停或达到本次请求上限，未继续请求模型。", 409);
  }
  async finish(attempt: Attempt, output?: Output, reason = "") {
    const { run, id, input, output: tokens, cached } = attempt;
    return this.transaction(async db => {
      const current = (await db.query<Row>("SELECT * FROM web_evaluations WHERE id=$1 FOR UPDATE", [run.id])).rows[0];
      const save = output && current?.state !== "cancelled" && current.cursor_index === run.cursor_index;
      const closed = await db.query(`UPDATE web_evaluation_attempts SET success=$2,input_tokens=$3,output_tokens=$4,
        cached_tokens=$5,finished=now() WHERE id=$1 AND finished IS NULL`, [id, !!save, input, tokens, cached]);
      if (!closed.rowCount || !current || current.state === "cancelled") return false;
      if (output && save) {
        const grade = "grade" in output;
        await db.query(`INSERT INTO web_evaluation_outputs(run_id,arm,item,answer,object_key,grade) VALUES($1,$2,$3,$4,$5,$6)`,
          [run.id, output.arm, output.item, grade ? null : output.bytes, grade ? null : output.path, grade ? output.grade : null]);
      }
      const cursor = current.cursor_index + Number(!!save);
      const state = cursor === run.spec.steps ? "completed" : current.state === "paused" || !save ? "paused" : "queued";
      await db.query("UPDATE web_evaluations SET cursor_index=$2,state=$3,reason=$4,updated=now() WHERE id=$1", [run.id, cursor, state, reason]);
      return !!save;
    });
  }
}
