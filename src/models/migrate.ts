import { readFile } from "node:fs/promises";
import { Pool } from "pg";

if (!process.env.DATABASE_URL) throw new Error("请配置独立数据库的 DATABASE_URL。");
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
try {
  const client = await pool.connect();
  try {
    await client.query(await readFile(new URL("../../migrations/001_models.sql", import.meta.url), "utf8"));
    await client.query(await readFile(new URL("../../migrations/002_research_sessions.sql", import.meta.url), "utf8"));
    console.log("模型配置与研究会话数据库迁移完成。");
  } finally {
    client.release();
  }
} catch {
  console.error("数据库迁移失败，请检查数据库连接及权限。");
  process.exitCode = 1;
} finally {
  await pool.end();
}
