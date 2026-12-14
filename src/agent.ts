import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager,
  type AgentSession, type ToolDefinition, type SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { composeSystemPrompt, type ResearchContext } from "./prompts.js";
import { catalogModels } from "./models/catalog.js";
import { ModelError } from "./models/errors.js";
import { createModelRuntime, type NetworkDependencies } from "./models/runtime.js";
import type { ResolvedConnection, SupportedApi } from "./models/types.js";
import { createResearchToolset, type ResearchConfig, type ResearchDependencies } from "./tools/index.js";
import { executionPolicy, type AuthorizeTool } from "./extensions/execution-policy.js";
import { requestContext, type RequestContext } from "./extensions/request-context.js";

export interface SessionOptions { provider: string; model: string; apiKey: string }
const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const promptUrl = new URL("../.pi/SYSTEM.md", import.meta.url);

export function createSettings(provider: string, modelId: string, contextWindow: number) {
  return SettingsManager.inMemory({
    defaultProvider: provider, defaultModel: modelId, defaultThinkingLevel: "medium",
    transport: "sse", httpIdleTimeoutMs: 300_000, cacheWarming: "off",
    compaction: {
      enabled: true,
      reserveTokens: Math.min(16_384, Math.floor(contextWindow / 4)),
      keepRecentTokens: Math.min(20_000, Math.floor(contextWindow / 4)),
    },
    retry: {
      enabled: true, maxRetries: 2, baseDelayMs: 2_000, maxAgentDelayMs: 60_000,
      provider: { timeoutMs: 300_000, maxRetries: 0, maxRetryDelayMs: 60_000 },
    },
    enableAnalytics: false, enableSkillCommands: false,
  });
}

/** CLI-only compatibility entry: Web callers use ModelService.resolveSelection(). */
function directSelection(options: SessionOptions): ResolvedConnection {
  if (!options.provider.trim() || !options.model.trim() || !options.apiKey.trim()) {
    throw new ModelError("MODEL_CONFIG_REQUIRED", "请配置 PI_PROVIDER、PI_MODEL 和 PI_API_KEY。参见 .env.example。");
  }
  const model = catalogModels(options.provider).find(m => m.id === options.model);
  if (!model || !["openai-completions", "openai-responses", "anthropic-messages"].includes(model.api)) {
    throw new ModelError("MODEL_NOT_FOUND", "所选供应商或模型不在当前支持的 Pi 目录中。");
  }
  return {
    apiKey: options.apiKey, source: "personal",
    connection: {
      id: "cli", ownerId: "cli", source: "builtin", name: model.name, providerId: model.provider,
      modelId: model.id, api: model.api as SupportedApi, baseUrl: model.baseUrl, fullUrl: false, enabled: true,
      profile: {
        contextWindow: model.contextWindow, maxTokens: model.maxTokens, reasoning: model.reasoning,
        input: model.input, compat: model.compat, source: "catalog", pricing: model.cost,
      },
    },
  };
}

/** Returns the official Pi session. The caller must dispose it after use. */
export async function createSession(
  options: SessionOptions | ResolvedConnection,
  dependencies: {
    researchContext?: ResearchContext;
    research?: ResearchConfig;
    /** 可信后端注入存储与测试依赖；不能采用 Web 请求提交的对象。 */
    researchDependencies?: ResearchDependencies;
    network?: NetworkDependencies;
    verificationTools?: ToolDefinition[];
    sessionManager?: SessionManager;
    sessionStartEvent?: SessionStartEvent;
    extensions?: { authorize: AuthorizeTool; context: () => RequestContext; onError?: Parameters<AgentSession["bindExtensions"]>[0]["onError"] };
  } = {},
): Promise<AgentSession> {
  const selected = "connection" in options ? options : directSelection(options);
  const { modelRuntime, model } = await createModelRuntime(selected, dependencies.network);
  const dialogue = dependencies.researchDependencies?.dialogue;
  const systemPrompt = composeSystemPrompt(
    [await readFile(promptUrl, "utf8"), dialogue?.instruction].filter(Boolean).join("\n\n"), dependencies.researchContext,
  );
  const verifying = dependencies.verificationTools !== undefined;
  const toolset = verifying ? undefined : createResearchToolset(
    dependencies.research, model.input.includes("image"), dependencies.researchDependencies, selected.connection.ownerId,
  );
  const customTools = dependencies.verificationTools ?? toolset!.tools;
  const settingsManager = createSettings(model.provider, model.id, model.contextWindow);
  if (selected.connection.profile.thinkingLevel !== undefined) settingsManager.setDefaultThinkingLevel(selected.connection.profile.thinkingLevel);
  const resourceLoader = new DefaultResourceLoader({
    cwd: projectRoot, agentDir: fileURLToPath(new URL("../.pi/", import.meta.url)), settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    extensionFactories: toolset ? [
      ...(dependencies.extensions ? [executionPolicy(dependencies.extensions.authorize), requestContext(dependencies.extensions.context)] : []),
      toolset.extensionFactory, ...(dialogue?.state ? [dialogue.extension] : []),
    ] : [],
    systemPrompt: fileURLToPath(promptUrl), systemPromptOverride: () => systemPrompt, appendSystemPromptOverride: () => [],
  });
  await resourceLoader.reload();
  if (resourceLoader.getExtensions().errors.length) throw new Error("研究扩展加载失败，请检查服务端扩展配置。");
  // A failed verification should return promptly, rather than silently repeat a paid probe.
  if (verifying) settingsManager.applyOverrides({ retry: { enabled: false } });
  const { session, modelFallbackMessage } = await createAgentSession({
    cwd: projectRoot, agentDir: fileURLToPath(new URL("../.pi/", import.meta.url)),
    modelRuntime, model, resourceLoader,
    // tools 是精确白名单；只注册研究工具不够，还必须明确排除默认编码工具。
    tools: customTools.map(tool => tool.name), customTools,
    sessionManager: dependencies.sessionManager ?? SessionManager.inMemory(projectRoot), settingsManager,
    sessionStartEvent: dependencies.sessionStartEvent,
  });
  if (modelFallbackMessage) {
    session.dispose();
    throw new ModelError("MODEL_SELECTION_CHANGED", "Pi 未能使用指定模型。");
  }
  if (dependencies.extensions) {
    try { await session.bindExtensions({ onError: dependencies.extensions.onError }); }
    catch (error) { session.dispose(); throw error; }
  }
  return session;
}
