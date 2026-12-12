import { Pool } from "pg";
import { PostgresSessionStore } from "../../src/sessions/postgres.js";
import { ResearchSessionService } from "../../src/sessions/service.js";
import { MemoryFileStore } from "../../src/research/file-store.js";
import { modelServer, selection } from "./model-server.js";
import { sandboxFixture } from "./research-sandbox.js";

const schema = process.argv[2];
if (!schema || !/^pi_session_test_[a-f0-9]+$/.test(schema) || !process.env.TEST_DATABASE_URL || !new URL(process.env.TEST_DATABASE_URL).pathname.endsWith("_test")) throw new Error("Invalid isolated test database");
const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: "-c search_path=" + schema });
const sandbox = sandboxFixture(), server = modelServer();
const store = new PostgresSessionStore(pool), saveCheckpoint = store.checkpoint.bind(store);
const checkpointCommitted = process.argv[3] === "committed";
let saved!: () => void;
const savedCheckpoint = new Promise<void>(resolve => { saved = resolve; });
store.checkpoint = async (scope, token, checkpoint) => {
  const hasNote = checkpoint.entries.some(entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "save_note");
  // 明确测试终止时的提交状态，不依赖数据库与下一次工具调用的先后速度。
  if (hasNote && !checkpointCommitted) await new Promise(() => {});
  await saveCheckpoint(scope, token, checkpoint);
  if (hasNote) saved();
};
const service = new ResearchSessionService({ store, files: new MemoryFileStore(), network: server.network,
  research: { sandbox: { baseUrl: "http://sandbox.internal", image: "test:1" } }, researchDependencies: { sandbox: sandbox.dependencies } });
try {
  const handle = await service.create(selection());
  sandbox.dependencies.interpreter = async () => ({ codes: { run: async () => {
    if (checkpointCommitted) await savedCheckpoint;
    process.send?.({ type: "running", scope: handle.scope });
    return new Promise(() => {});
  } } });
  server.toolCalls.push({ name: "save_note", args: { title: "已完成工作", content: "进程退出后仍应保留" } }, { name: "run_python", args: { title: "未确认计算", code: "print(1)" } });
  await handle.prompt("保存记录并计算");
} catch { process.send?.({ type: "failed" }); process.exitCode = 1; await service.close(); await pool.end(); }
