import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { parseResearchConfig, type ResearchConfig } from "../research/config.js";
import { createSourceReader, type ResearchNetwork } from "../research/http.js";
import { ResearchState } from "../research/state.js";
import { researchLimitsSchema } from "../research/limits.js";
import { calculationResults } from "./calculation-results.js";
import { searchWeb } from "../research/search.js";
import { createPythonRunner, type SandboxDependencies } from "../research/python.js";
import { createSearchWebTool } from "./search-web.js";
import { createReadSourceTool } from "./read-source.js";
import { createSearchMaterialsTool } from "./search-materials.js";
import { createReadMaterialTool } from "./read-material.js";
import { createViewPdfPageTool } from "./view-pdf-page.js";
import { createSaveNoteTool } from "./save-note.js";
import { createRunPythonTool } from "./run-python.js";
import type { WorkspaceAccess } from "./shared.js";

export { loadResearchConfig, type ResearchConfig } from "../research/config.js";
export type { ResearchProgress, ResearchToolDetails } from "./progress.js";
export { ResearchState } from "../research/state.js";
export { MemoryFileStore, type FileStore, type FileScope, type FileRef, type FileWrite, type FileLimits } from "../research/file-store.js";
export type { WorkspaceSnapshot } from "../research/workspace.js";
export type { ResearchLimits } from "../research/limits.js";
export interface ResearchDependencies { network?: ResearchNetwork; sandbox?: SandboxDependencies; state?: ResearchState }

export function createResearchTools(config: ResearchConfig = {}, supportsImages = false, dependencies: ResearchDependencies = {}): ToolDefinition[] {
  return createResearchToolset(config, supportsImages, dependencies).tools;
}

export function createResearchToolset(config: ResearchConfig = {}, supportsImages = false, dependencies: ResearchDependencies = {}, ownerId: string = randomUUID()) {
  const snapshot = parseResearchConfig(config);
  const limits = researchLimitsSchema.parse(snapshot.limits ?? {});
  const state = dependencies.state ?? new ResearchState();
  const workspace: WorkspaceAccess = ctx => state.workspace({ ownerId, sessionId: ctx.sessionManager.getSessionId() }, limits);
  const tools: ToolDefinition[] = [
    createReadSourceTool(workspace, createSourceReader(dependencies.network, limits.maxSourceBytes), supportsImages),
    createSearchMaterialsTool(workspace), createReadMaterialTool(workspace), createSaveNoteTool(workspace),
  ];
  if (supportsImages) tools.push(createViewPdfPageTool(workspace));
  if (snapshot.search) {
    const search = snapshot.search;
    tools.unshift(createSearchWebTool(workspace, (input, signal) => searchWeb(search, input, signal, dependencies.network)));
  }
  if (snapshot.sandbox) tools.push(createRunPythonTool(workspace, createPythonRunner(snapshot.sandbox, dependencies.sandbox, limits.maxOutputBytes)));
  return { tools, extensionFactory: calculationResults(workspace) };
}
