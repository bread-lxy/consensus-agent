import { MemoryFileStore, type FileStore, type FileScope } from "./file-store.js";
import { ResearchWorkspace, type WorkspaceSnapshot } from "./workspace.js";
import { defaultResearchLimits, type ResearchLimits } from "./limits.js";

/** 由可信后端持有；当前内存实现随服务实例释放，不能承担历史持久化。 */
export class ResearchState {
  private readonly workspaces = new Map<string, ResearchWorkspace>();
  constructor(readonly files: FileStore = new MemoryFileStore(), private readonly save?: (scope: FileScope, snapshot: WorkspaceSnapshot) => Promise<void>) {}

  workspace(scope: FileScope, limits?: ResearchLimits): ResearchWorkspace {
    const key = JSON.stringify([scope.ownerId, scope.sessionId]);
    let workspace = this.workspaces.get(key);
    if (!workspace) { workspace = new ResearchWorkspace({ ...scope }, this.files, { ...(limits ?? defaultResearchLimits) }, this.save ? snapshot => this.save!(scope, snapshot) : undefined); this.workspaces.set(key, workspace); }
    else if (limits && (Object.keys(limits) as (keyof ResearchLimits)[]).some(key => workspace!.limits[key] !== limits[key])) {
      throw new Error("已有研究会话的容量配置不一致；恢复时应使用相同的服务端配置。");
    }
    return workspace;
  }
  exportState(scope: FileScope): WorkspaceSnapshot {
    // 尚未调用研究工具的会话也可导出空快照，不提前固定其容量配置。
    const workspace = this.workspaces.get(JSON.stringify([scope.ownerId, scope.sessionId])) ?? new ResearchWorkspace(scope, this.files);
    return workspace.exportState();
  }
  restoreState(scope: FileScope, snapshot: WorkspaceSnapshot, limits: ResearchLimits = defaultResearchLimits): void {
    this.workspace(scope, limits).restoreState(snapshot);
  }
}
