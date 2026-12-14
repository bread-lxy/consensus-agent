import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { parseResearchConfig, type ResearchConfig } from "../research/config.js";
import { createSourceReader, type ResearchNetwork } from "../research/http.js";
import { ResearchState } from "../research/state.js";
import { researchLimitsSchema } from "../research/limits.js";
import { calculationResults } from "./calculation-results.js";
import { searchWeb } from "../research/search.js";
import { createRenderedReader } from "../research/firecrawl.js";
import { ResearchError } from "../research/errors.js";
import type { SandboxDependencies } from "../research/python.js";
import { createCalculationRunner } from "../research/calculation-runner.js";
import { createSearchWebTool } from "./search-web.js";
import { createReadSourceTool } from "./read-source.js";
import { createSearchMaterialsTool } from "./search-materials.js";
import { createReadMaterialTool } from "./read-material.js";
import { createViewPdfPageTool } from "./view-pdf-page.js";
import type { ResearchDialogue } from "../sessions/dialogue.js";
import { createSaveNoteTool, createReportTool } from "./save-note.js";
import { createRunPythonTool } from "./run-python.js";
import type { WorkspaceAccess } from "./shared.js";

export { loadResearchConfig, type ResearchConfig } from "../research/config.js";
export type { ResearchProgress, ResearchToolDetails } from "./progress.js";
export { ResearchState } from "../research/state.js";
export { MemoryFileStore, type FileStore, type FileScope, type FileRef, type FileWrite, type FileLimits } from "../research/file-store.js";
export type { WorkspaceSnapshot } from "../research/workspace.js";
export type { ResearchLimits } from "../research/limits.js";
export interface ResearchExecution {
  begin(toolCallId: string, toolName: string, input: Record<string, unknown>): Promise<void>;
  finish(toolCallId: string, error?: unknown): Promise<void>;
}
export interface ResearchDependencies { dialogue?: ResearchDialogue; network?: ResearchNetwork; sandbox?: SandboxDependencies; state?: ResearchState; execution?: ResearchExecution }

export function createResearchTools(config: ResearchConfig = {}, supportsImages = false, dependencies: ResearchDependencies = {}): ToolDefinition[] {
  return createResearchToolset(config, supportsImages, dependencies).tools;
}

export function createResearchToolset(config: ResearchConfig = {}, supportsImages = false, dependencies: ResearchDependencies = {}, ownerId: string = randomUUID()) {
  const snapshot = parseResearchConfig(config);
  const limits = researchLimitsSchema.parse(snapshot.limits ?? {});
  const state = dependencies.state ?? new ResearchState();
  const workspace: WorkspaceAccess = ctx => state.workspace({ ownerId, sessionId: ctx.sessionManager.getSessionId() }, limits);
  const tools: ToolDefinition[] = [
    createReadSourceTool(workspace, createSourceReader(dependencies.network, limits.maxSourceBytes, snapshot.reader?.secUserAgent), supportsImages,
      snapshot.reader?.firecrawlApiKey ? createRenderedReader(snapshot.reader.firecrawlApiKey, dependencies.network, limits.maxSourceBytes) : undefined),
    createSearchMaterialsTool(workspace), createReadMaterialTool(workspace),
    createSaveNoteTool(workspace, dependencies.dialogue?.expected ? "discussion" : dependencies.dialogue ? "web" : "default"),
  ];
  if (supportsImages) tools.push(createViewPdfPageTool(workspace));
  if (snapshot.search) {
    const search = snapshot.search;
    const available = [search, ...(snapshot.searchAlternatives ?? [])];
    const tool = createSearchWebTool(workspace, (input, signal) => {
      const selected = input.provider ? available.find(item => item.provider === input.provider) : search;
      if (!selected) throw new ResearchError("SEARCH_PROVIDER_DISABLED", "请求的搜索服务未启用。", `可用服务：${available.map(item => item.provider).join("、")}；省略 provider 使用默认服务。`);
      return searchWeb(selected, input, signal, dependencies.network);
    });
    tool.description += ` 当前可用服务：${available.map(item => item.provider).join("、")}；默认 ${search.provider}。`;
    tools.unshift(tool);
  }
  if (snapshot.sandbox) tools.push(createRunPythonTool(workspace, createCalculationRunner(snapshot.sandbox, dependencies.sandbox, limits.maxOutputBytes)));
  const dialogue = dependencies.dialogue;
  if (dialogue) {
    if (dialogue.expected) tools.push(dialogue.tool(workspace, Boolean(snapshot.search)));
    else tools.push(createReportTool(workspace));
  }
  const execution = dependencies.execution;
  const durableTools = execution ? tools.map(tool => {
    if (!["search_web", "read_source", "save_note", "save_report", "run_python"].includes(tool.name)) return tool;
    return { ...tool, execute: async (...args: Parameters<ToolDefinition["execute"]>) => {
      const [id, input, , , ctx] = args;
      // 这是执行事务的一部分。只读工具的审计仍统一走 session.subscribe。
      await execution.begin(id, tool.name, input as Record<string, unknown>);
      let result: Awaited<ReturnType<ToolDefinition["execute"]>> | undefined, failure: unknown;
      try { result = await tool.execute(...args); } catch (error) { failure = error; }
      try { await workspace(ctx).persist(); await execution.finish(id, failure); }
      catch { throw new Error(`${failure instanceof Error ? failure.message + " " : ""}恢复记录暂时无法完整保存；已保存材料仍可读取，请勿假定重新执行不会产生重复费用。`); }
      if (failure !== undefined) throw failure;
      if (tool.name === "save_report" || (tool.name === "save_note" && (input as {result?: {kind?: string}}).result?.kind === "report")) dialogue?.reportSaved();
      // 最后一次模型请求已经交付报告时无需再请求一次总结。
      return dialogue?.reportEndsRun ? { ...result!, terminate: true } : result!;
    } };
  }) : tools;
  return { tools: durableTools, extensionFactory: calculationResults(workspace) };
}
