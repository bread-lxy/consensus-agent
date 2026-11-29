import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createApp } from "./app.js";
import { config, projectRoot } from "./config.js";
import { Repository } from "./db/repository.js";
import { ResearchEngine } from "./engine.js";
import { exportReportPdf } from "./export.js";
import { ModelRegistry } from "./model-registry.js";
import { StrategyService } from "./strategies.js";
import { codexTitleGenerator, TitleService } from "./titles.js";
import { createMcpHandler } from "./tools.js";

const temporaryDirectory = join(config.DATA_DIR, "runtime", "tmp");
await mkdir(temporaryDirectory, { recursive: true });
process.env.TMP = temporaryDirectory;
process.env.TEMP = temporaryDirectory;
const repo = new Repository(config.DATABASE_URL);
await repo.initialize();
const options = {
  databaseUrl: config.DATABASE_URL,
  dataDir: config.DATA_DIR,
  executable: config.CODEX_EXECUTABLE,
  origin: "http://127.0.0.1:" + config.PORT,
  secret: config.MCP_SECRET,
  model: config.MODEL,
  concurrency: config.MAX_CONCURRENT_RESEARCH,
};
const modelRegistry = new ModelRegistry(
  repo,
  config.MODEL_SECRET ?? config.MCP_SECRET,
);
const engine = new ResearchEngine(repo, { ...options, modelRegistry });
const titles = new TitleService(
  repo,
  config.DATABASE_URL,
  codexTitleGenerator(options),
);
const strategies = new StrategyService(repo, engine, options);
engine.onTaskFinished = (taskId) => strategies.finished(taskId);
const app = await createApp({
  repo,
  origin: config.WEB_ORIGIN,
  additionalOrigins: config.WEB_ORIGINS,
  secureCookies: config.COOKIE_SECURE,
  webRoot: resolve(projectRoot, "apps/web/dist"),
  runtimeStatus: () => engine.runtimeStatus(),
  loginRuntime: () => engine.loginRuntime(),
  modelRegistry,
  builtinModels: () => engine.models(),
  enqueue: (id, message) => engine.enqueue(id, message),
  enqueueTitle: (id) => titles.enqueue(id),
  receive: (id) => engine.receive(id),
  cancel: (id) => engine.cancel(id),
  proposeStrategy: (rationale) => strategies.propose(rationale),
  evaluateStrategy: (id) => strategies.evaluate(id),
  activateStrategy: (id, runId) => strategies.activate(id, runId),
  inspectEvaluation: (id) => strategies.inspect(id),
  mcp: createMcpHandler(repo, {
    secret: config.MCP_SECRET,
    dataDir: config.DATA_DIR,
    signalFor: (id) => engine.signalFor(id),
  }),
  exportPdf: async (id) =>
    exportReportPdf(await repo.getBundle(id), config.DATA_DIR),
});
await app.listen({ host: config.HOST, port: config.PORT });
await engine.start();
await titles.start();
await strategies.recoverPreparedTasks();
app.log.info(
  { url: "http://" + config.HOST + ":" + config.PORT },
  "Research agent is ready",
);
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  await titles.stop();
  await engine.stop();
  await app.close();
  await repo.close();
}
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    void shutdown().then(() => process.exit(0));
  });
