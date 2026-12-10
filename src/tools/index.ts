import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { parseResearchConfig, type ResearchConfig } from "../research/config.js";
import { createSourceReader, type ResearchNetwork } from "../research/http.js";
import { ResearchWorkspace } from "../research/workspace.js";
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
export interface ResearchDependencies { network?: ResearchNetwork; sandbox?: SandboxDependencies }

export function createResearchTools(config: ResearchConfig = {}, supportsImages = false, dependencies: ResearchDependencies = {}): ToolDefinition[] {
  const snapshot = parseResearchConfig(config);
  const workspaces = new Map<string, ResearchWorkspace>();
  const workspace: WorkspaceAccess = ctx => {
    const id = ctx.sessionManager.getSessionId();
    let store = workspaces.get(id);
    if (!store) { store = new ResearchWorkspace(); workspaces.set(id, store); }
    return store;
  };
  const tools: ToolDefinition[] = [
    createReadSourceTool(workspace, createSourceReader(dependencies.network), supportsImages),
    createSearchMaterialsTool(workspace), createReadMaterialTool(workspace), createSaveNoteTool(workspace),
  ];
  if (supportsImages) tools.push(createViewPdfPageTool(workspace));
  if (snapshot.search) {
    const search = snapshot.search;
    tools.unshift(createSearchWebTool(workspace, (input, signal) => searchWeb(search, input, signal, dependencies.network)));
  }
  if (snapshot.sandbox) tools.push(createRunPythonTool(workspace, createPythonRunner(snapshot.sandbox, dependencies.sandbox)));
  return tools;
}
