import { readFile } from "node:fs/promises";
import { Pool } from "pg";
if (!process.env.DATABASE_URL) throw new Error("请配置 DATABASE_URL。");
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
try {
  const client = await pool.connect();
  try { await client.query(await readFile(new URL("../../migrations/003_web.sql", import.meta.url), "utf8")); }
  finally { client.release(); }
  console.log("Web 接入数据库迁移完成。");
} catch { console.error("Web 数据库迁移失败，请先执行核心数据库迁移并检查权限。"); process.exitCode = 1; }
finally { await pool.end(); }
