import { readFile } from "node:fs/promises";
import type { Pool } from "pg";

/** 发布进程串行执行新增迁移；HTTP 请求不运行建表操作。 */
export async function migrateWeb(pool: Pool) {
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock(58217, 3)");
    for (const name of ["001_models.sql", "002_research_sessions.sql", "003_web.sql", "004_web_product.sql", "005_web_research_start.sql", "006_web_workflow.sql", "007_web_title_generation.sql", "008_web_title_retries.sql", "009_web_research_tools.sql", "010_web_request_handoff.sql", "011_web_discussion.sql", "012_evaluations.sql"]) {
      await client.query(await readFile(new URL("../../migrations/" + name, import.meta.url), "utf8"));
    }
  } catch (error) { await client.query("ROLLBACK").catch(() => {}); throw error; }
  finally { await client.query("SELECT pg_advisory_unlock(58217, 3)").catch(() => {}); client.release(); }
}
