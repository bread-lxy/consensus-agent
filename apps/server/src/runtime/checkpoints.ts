import type { ModelMessage } from "ai";
import type { Repository } from "../db/repository.js";

export type ResearchRole =
  | "researcher"
  | "investigator"
  | "writer"
  | "reviewer";
export interface PendingRuntimeTool {
  operationId: string;
  name: string;
  input: Record<string, unknown>;
  completed: boolean;
  output?: unknown;
}
export interface RuntimeCheckpoint {
  version: 1;
  modelIdentity: string;
  messages: ModelMessage[];
  /** Complete audit history; context-window trimming applies only to messages. */
  history?: ModelMessage[];
  pending: PendingRuntimeTool[];
  updatedAt: string;
  completion?: { promptHash: string; text: string; output?: unknown };
}
export interface RuntimeCheckpointStore {
  load(threadId: string): Promise<RuntimeCheckpoint | null>;
  save(threadId: string, checkpoint: RuntimeCheckpoint): Promise<void>;
}

/** Task ownership is established by the engine; this store is never exposed as a model tool. */
export class RepositoryCheckpointStore implements RuntimeCheckpointStore {
  constructor(
    private readonly repo: Pick<Repository, "getSetting" | "setSetting">,
    private readonly taskId: string,
  ) {}
  load(threadId: string) {
    return this.repo.getSetting<RuntimeCheckpoint>(this.key(threadId));
  }
  async save(threadId: string, checkpoint: RuntimeCheckpoint) {
    await this.repo.setSetting(this.key(threadId), checkpoint);
  }
  private key(threadId: string) {
    if (!/^[a-zA-Z0-9:_-]{1,200}$/.test(threadId))
      throw new Error("Invalid research thread identifier");
    return `runtime-checkpoint:${this.taskId}:${threadId}`;
  }
}
