import { Pool } from "pg";
import { openModelService } from "../models/index.js";
import { KeyCipher } from "../models/crypto.js";
import { seedSuite } from "../evaluation/catalog.js";
import { migrateWeb } from "./migrations.js";
import { ProductService } from "./product.js";
import { ResearchToolService } from "./tool-settings.js";

/** 发布步骤使用所有者连接完成迁移；运行服务只需要业务数据读写权限。 */
async function prepare() {
  const models = openModelService();
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 15000 });
  try {
    await migrateWeb(pool);
    await seedSuite(pool, process.env.EVALUATION_CASES_GZIP);
    const product = new ProductService(pool, models.service, new KeyCipher(process.env.MODEL_ENCRYPTION_KEY ?? ""));
    // 沿用原有转换入口，只重新加密旧配置，不调用模型验证接口。
    await product.stageLegacyModels(process.env.MODEL_SECRET ?? process.env.MCP_SECRET);
    await new ResearchToolService(pool, new KeyCipher(process.env.MODEL_ENCRYPTION_KEY ?? "")).stageLegacy(process.env.MODEL_SECRET ?? process.env.MCP_SECRET);
    console.log("数据库迁移与旧模型连接准备完成，未调用模型。");
  } finally { await Promise.allSettled([pool.end(), models.close()]); }
}

prepare().catch(() => {
  console.error("数据库发布准备失败，已停止后续发布。请核对迁移连接、加密密钥和数据库权限。");
  process.exitCode = 1;
});
