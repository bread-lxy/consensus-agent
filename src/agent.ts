import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createExtensionRuntime,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ResourceLoader,
} from "@earendil-works/pi-coding-agent";

export interface SessionOptions {
  provider: string;
  model: string;
  apiKey: string;
}

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const promptUrl = new URL("../.pi/SYSTEM.md", import.meta.url);

/** Create an isolated official Pi session; the caller owns its disposal. */
export async function createSession(options: SessionOptions): Promise<AgentSession> {
  const provider = options.provider.trim();
  const modelId = options.model.trim();
  const apiKey = options.apiKey.trim();
  if (!provider || !modelId || !apiKey) {
    throw new Error("请配置 PI_PROVIDER、PI_MODEL 和 PI_API_KEY。参见 .env.example。");
  }

  // Official in-memory storage keeps credentials out of personal Pi files.
  const credentials = new InMemoryCredentialStore();
  await credentials.modify(provider, async () => ({ type: "api_key", key: apiKey }));
  const modelRuntime = await ModelRuntime.create({
    credentials,
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  const model = modelRuntime.getModel(provider, modelId);
  if (!model) {
    throw new Error("所选供应商或模型不在 Pi 1.8.0 内置目录中，请检查 PI_PROVIDER 和 PI_MODEL。");
  }

  const systemPrompt = (await readFile(promptUrl, "utf8")).trim();
  if (!systemPrompt) throw new Error(".pi/SYSTEM.md 不能为空。");
  const extensionRuntime = createExtensionRuntime();
  // Explicit resources avoid discovering personal skills, extensions or instructions.
  const resourceLoader: ResourceLoader = {
    getExtensions: () => ({ extensions: [], errors: [], runtime: extensionRuntime }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => systemPrompt,
    getSystemPromptSource: () => ({ path: fileURLToPath(promptUrl) }),
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  };

  const { session, modelFallbackMessage } = await createAgentSession({
    cwd: projectRoot,
    agentDir: fileURLToPath(new URL("../.pi/", import.meta.url)),
    modelRuntime,
    model,
    resourceLoader,
    tools: [],
    sessionManager: SessionManager.inMemory(projectRoot),
    settingsManager: SettingsManager.inMemory(),
  });
  if (modelFallbackMessage) {
    session.dispose();
    throw new Error("Pi 未能使用指定模型，请检查模型配置。");
  }
  return session;
}