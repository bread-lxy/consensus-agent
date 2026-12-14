import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { AccountService } from "../../src/web/auth.js";
import { ProductService } from "../../src/web/product.js";
import { migrateWeb } from "../../src/web/migrations.js";
import { PostgresWebStore } from "../../src/web/store.js";
import { createWebApp } from "../../src/web/app.js";
import { PostgresSessionStore } from "../../src/sessions/postgres.js";
import { ResearchSessionService } from "../../src/sessions/service.js";
import { MemoryFileStore } from "../../src/research/file-store.js";
import { ModelService } from "../../src/models/service.js";
import { ModelRepository } from "../../src/models/repository.js";
import { KeyCipher } from "../../src/models/crypto.js";
import { modelServer } from "./model-server.js";
import { EvaluationService } from "../../src/evaluation/service.js";
import { ResearchToolService } from "../../src/web/tool-settings.js";

/** 真实数据库与 Pi，只替换模型网络；每次运行创建独立 schema。 */
export async function productFixture(trial = false) {
  const database = process.env.TEST_DATABASE_URL;
  if (!database || !new URL(database).pathname.endsWith("_test")) throw new Error("需要独立的 TEST_DATABASE_URL，数据库名称以 _test 结尾。");
  const schema = "pi_product_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString: database });
  await admin.query("CREATE SCHEMA " + schema);
  const pool = new Pool({ connectionString: database, options: "-c search_path=" + schema, max: 16 });
  await migrateWeb(pool);
  // 以下字段与主分支 schema.ts 一致；旧业务数据不通过 Pi 迁移改写。
  await pool.query(`CREATE TABLE research_tasks(id uuid PRIMARY KEY,owner_id uuid REFERENCES app_users(id),payload jsonb NOT NULL,created_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE research_entities(id uuid PRIMARY KEY,task_id uuid REFERENCES research_tasks(id),kind text NOT NULL,payload jsonb NOT NULL);
    CREATE TABLE research_figure_images(figure_id uuid PRIMARY KEY,task_id uuid REFERENCES research_tasks(id),png bytea NOT NULL);
    CREATE TABLE model_providers(id text PRIMARY KEY,owner_id uuid REFERENCES app_users(id),name text,protocol text,base_url text,full_url boolean,model_id text,enabled boolean,configuration jsonb,encrypted_api_key text);`);
  const server = modelServer(), cipher = new KeyCipher(randomBytes(32).toString("base64"));
  const models = new ModelService(new ModelRepository(pool), cipher, { network: server.network,
    trial: trial ? { modelId: "mock:free", apiKey: "fixture-free-key", dailyRequests: 45, requestsPerMinute: 18 } : undefined });
  const accounts = new AccountService(pool, false), product = new ProductService(pool, models, cipher);
  const researchTools = new ResearchToolService(pool, cipher);
  const research = new ResearchSessionService({ store: new PostgresSessionStore(pool), files: new MemoryFileStore(), network: server.network, resolveResearch: owner => researchTools.resolve(owner) });
  const store = new PostgresWebStore(pool); await store.start();
  const evaluations = new EvaluationService({ pool, models, tools: researchTools, network: server.network, commit: "fixture" });
  const web = await createWebApp({ models, research, store, evaluations,
    allowedOrigins: ["http://localhost:4310", "http://127.0.0.1:4310"],
    authenticate: async request => { const user = await accounts.user(request); return user ? { ownerId: user.id } : null; },
    publicRoutes: app => accounts.routes(app), apiRoutes: async (api, identity) => { await product.routes(api, identity); researchTools.routes(api, identity); },
    runOptions: owner => researchTools.runOptions(owner),
  });
  const close = async () => { await web.app.close(); await research.close(); await store.close(); await pool.end(); await admin.query("DROP SCHEMA " + schema + " CASCADE"); await admin.end(); };
  return { ...web, evaluations, accounts, product, researchTools, models, store, pool, schema, server, cipher, close };
}
