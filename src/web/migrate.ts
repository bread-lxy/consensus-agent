import { Pool } from "pg";
import { migrateWeb } from "./migrations.js";
if (!process.env.DATABASE_URL) throw new Error("请配置 DATABASE_URL。");
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
try {
  await migrateWeb(pool);
  console.log("Web 接入数据库迁移完成。");
} catch { console.error("Web 数据库迁移失败，请先执行核心数据库迁移并检查权限。"); process.exitCode = 1; }
finally { await pool.end(); }
