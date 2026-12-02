import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { eq } from "drizzle-orm";
import { createApp } from "./app.js";
import { CodexConnectorBroker } from "./codex-connector/broker.js";
import { builtinModels, config, projectRoot } from "./config.js";
import { Repository } from "./db/repository.js";
import { users } from "./db/schema.js";
import { ChartService } from "./domain/chart.js";
import { ResearchEngine } from "./engine.js";
import { CloudEvolutionRunner, EvolutionSigner } from "./evolution/cloud.js";
import { EvolutionRepository } from "./evolution/repository.js";
import { EvolutionService } from "./evolution/service.js";
import { EvolutionWorker } from "./evolution/worker.js";
import { exportReportPdf } from "./export.js";
import { ModelAccess } from "./model-access.js";
import { ModelRegistry } from "./model-registry.js";
import { StrategyService } from "./strategies.js";
import { aiTitleGenerator, TitleService } from "./titles.js";
import { ToolSettings } from "./tool-settings.js";
import { createMcpHandler } from "./tools.js";
import { TrialProvider } from "./trial-provider.js";

const temporaryDirectory = join(config.DATA_DIR, "runtime", "tmp");
await mkdir(temporaryDirectory, { recursive: true });
process.env.TMP = temporaryDirectory;
process.env.TEMP = temporaryDirectory;
const repo = new Repository(config.DATABASE_URL);
await repo.initialize();
const toolSettings = new ToolSettings(
  repo,
  config.MODEL_SECRET ?? config.MCP_SECRET,
);
const options = {
  databaseUrl: config.DATABASE_URL,
  dataDir: config.DATA_DIR,
  origin: "http://127.0.0.1:" + config.PORT,
  secret: config.MCP_SECRET,
  model: config.MODEL,
  concurrency: config.MAX_CONCURRENT_RESEARCH,
  toolSettings,
  defaultProvider: {
    protocol: config.MODEL_PROTOCOL,
    baseUrl: config.MODEL_BASE_URL,
    apiKey: config.MODEL_API_KEY ?? "",
    providerId: "server-default",
    fullUrl: false,
    models: builtinModels,
  },
};
const modelRegistry = new ModelRegistry(
  repo,
  config.MODEL_SECRET ?? config.MCP_SECRET,
);
const [legacyAccount] = await repo.db
  .select({ id: users.id })
  .from(users)
  .where(eq(users.legacy, true));
if (legacyAccount) await modelRegistry.migrateLegacyProviders(legacyAccount.id);
const trial = new TrialProvider(repo, modelRegistry, {
  apiKey: config.TRIAL_OPENROUTER_API_KEY,
  model: config.TRIAL_MODEL,
  dailyRequests: config.TRIAL_DAILY_REQUESTS,
  dailyTasks: config.TRIAL_DAILY_TASKS_PER_ACCOUNT,
  maxConcurrent: config.TRIAL_MAX_CONCURRENT_RESEARCH,
  requestsPerMinute: config.TRIAL_REQUESTS_PER_MINUTE,
});
const codexConnector = new CodexConnectorBroker(repo);
const modelAccess = new ModelAccess(
  repo,
  modelRegistry,
  trial,
  options.defaultProvider,
  codexConnector,
);
const engine = new ResearchEngine(repo, {
  ...options,
  modelRegistry,
  modelAccess,
  codexConnector,
  publicOrigin:
    config.CODEX_CONNECTOR_PUBLIC_ORIGIN ?? config.RENDER_EXTERNAL_URL,
});
const titles = new TitleService(
  repo,
  config.DATABASE_URL,
  aiTitleGenerator({ ...options, modelAccess }, modelRegistry),
);
const strategies = new StrategyService(repo, engine, options);
const evolutionStore = new EvolutionRepository(repo);
const evolutionSigner = new EvolutionSigner(config.MCP_SECRET);
const cloudRunner = config.EVOLUTION_RUNNER_URL
  ? new CloudEvolutionRunner(config.EVOLUTION_RUNNER_URL, evolutionSigner)
  : undefined;
const evolutionWorker = new EvolutionWorker({
  store: evolutionStore,
  engine,
  cloud: cloudRunner,
});
engine.attachEvolution(evolutionStore, evolutionWorker);
const evolution = new EvolutionService({
  repo,
  store: evolutionStore,
  engine,
  worker: evolutionWorker,
  databaseUrl: config.DATABASE_URL,
  dataDir: config.DATA_DIR,
});
engine.onTaskFinished = async (taskId) => {
  await strategies.finished(taskId);
  await evolution.finished(taskId);
};
const charts = new ChartService(repo, { dataDir: config.DATA_DIR });
const app = await createApp({
  codexConnector,
  evolution,
  evolutionPublicKey: cloudRunner ? evolutionSigner.publicKey : undefined,
  charts,
  repo,
  origin: config.WEB_ORIGIN,
  additionalOrigins: config.WEB_ORIGINS,
  secureCookies: config.COOKIE_SECURE,
  webRoot: resolve(projectRoot, "apps/web/dist"),
  ready: () => engine.isReady(),
  runtimeStatus: (ownerId) => engine.runtimeStatus(ownerId),
  loginRuntime: () => engine.loginRuntime(),
  modelRegistry,
  modelAccess,
  toolSettings,
  builtinModels: (ownerId) => engine.models(ownerId),
  enqueue: (id, message) => engine.enqueue(id, message),
  enqueueTitle: (id) => titles.enqueue(id),
  receive: (id) => engine.receive(id),
  cancel: (id) => engine.cancel(id),
  proposeStrategy: (rationale, ownerId) =>
    strategies.propose(rationale, ownerId),
  evaluateStrategy: (id, ownerId) => strategies.evaluate(id, ownerId),
  activateStrategy: (id, runId, ownerId) =>
    strategies.activate(id, runId, ownerId),
  inspectEvaluation: (id, ownerId) => strategies.inspect(id, ownerId),
  listStrategies: (ownerId) => strategies.list(ownerId),
  listStrategyRuns: (id, ownerId) => strategies.runs(id, ownerId),
  mcp: createMcpHandler(repo, {
    secret: config.MCP_SECRET,
    dataDir: config.DATA_DIR,
    toolSettings,
    signalFor: (id) => engine.signalFor(id),
  }),
  exportPdf: async (id) =>
    exportReportPdf(
      await repo.getBundle(id),
      config.DATA_DIR,
      await charts.exportAssets(
        id,
        (await repo.getTask(id))?.reportMarkdown ?? "",
      ),
    ),
});
await app.listen({ host: config.HOST, port: config.PORT });
// Health and account configuration remain available while the trial provider is verified.
void trial.refresh().catch((error: unknown) => app.log.error(error));
await evolution.startQueue();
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
  await evolution.stop();
  await titles.stop();
  await engine.stop();
  await codexConnector.close();
  await app.close();
  await repo.close();
}
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    void shutdown().then(() => process.exit(0));
  });
