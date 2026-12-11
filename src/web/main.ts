import { startWebServer } from "./index.js";

try {
  const server = await startWebServer();
  console.log(`Consensus Web API: ${server.address}`);
  const stop = () => { void server.close().catch(() => { console.error("WEB_SHUTDOWN_FAILED"); process.exitCode = 1; }); };
  process.once("SIGINT", stop); process.once("SIGTERM", stop);
} catch {
  console.error("WEB_START_FAILED：请检查认证模块、数据库迁移、模型加密密钥及对象存储配置。");
  process.exitCode = 1;
}
