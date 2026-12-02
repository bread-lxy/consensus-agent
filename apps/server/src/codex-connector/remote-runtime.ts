import type { RuntimeStatus } from "@consensus/contracts";
import type {
  RuntimeEvent,
  RuntimeThread,
  ThreadOptions,
  TurnOptions,
  TurnResult,
} from "../runtime/codex.js";
import {
  type ConnectorMethod,
  ConnectorModel,
  ConnectorRuntimeStatus,
  ConnectorThreadOptions,
  type RuntimeConfiguration,
  RuntimeThreadResult,
  RuntimeTurnResult,
} from "./protocol.js";

export interface RemoteRequestOptions {
  signal?: AbortSignal;
  onEvent?: (event: RuntimeEvent) => void | Promise<void>;
  timeoutMs?: number;
}
export interface RemoteRuntimeTransport {
  request(
    method: ConnectorMethod,
    params: unknown,
    options?: RemoteRequestOptions,
  ): Promise<unknown>;
  release(): void;
}

/** Runs only model sessions remotely; the owning cloud engine retains research state. */
export class RemoteCodexRuntime {
  private initialization?: Promise<void>;
  private closed = false;
  constructor(
    private readonly transport: RemoteRuntimeTransport,
    private readonly configuration: RuntimeConfiguration,
    private readonly providerId: string,
  ) {}

  private async initialize() {
    if (this.closed) throw new Error("本机连接器会话已经关闭");
    this.initialization ??= this.transport
      .request("create", this.configuration)
      .then(() => undefined);
    await this.initialization;
  }
  async start(): Promise<RuntimeStatus> {
    await this.initialize();
    return ConnectorRuntimeStatus.parse(
      await this.transport.request("start", {}),
    );
  }
  async status(): Promise<RuntimeStatus> {
    await this.initialize();
    return ConnectorRuntimeStatus.parse(
      await this.transport.request("status", {}),
    );
  }
  async models() {
    await this.initialize();
    return ConnectorModel.array().parse(
      await this.transport.request("models", {}),
    );
  }
  async startThread(options: ThreadOptions = {}): Promise<RuntimeThread> {
    await this.initialize();
    // Paths are chosen by the local connector, never by a remote prompt or client.
    const { cwd: _cwd, ...safeOptions } = options;
    const result = RuntimeThreadResult.parse(
      await this.transport.request("startThread", {
        options: ConnectorThreadOptions.parse(safeOptions),
      }),
    );
    return { ...result, modelProvider: this.providerId };
  }
  async resumeThread(
    threadId: string,
    options: ThreadOptions = {},
  ): Promise<RuntimeThread> {
    await this.initialize();
    const { cwd: _cwd, ...safeOptions } = options;
    const result = RuntimeThreadResult.parse(
      await this.transport.request("resumeThread", {
        threadId,
        options: ConnectorThreadOptions.parse(safeOptions),
      }),
    );
    if (result.threadId !== threadId)
      throw new Error("本机连接器恢复了错误的研究线程");
    return { ...result, modelProvider: this.providerId };
  }
  async runTurn(options: TurnOptions): Promise<TurnResult> {
    if (options.signal?.aborted)
      throw Object.assign(new Error("研究已取消"), { code: "ABORTED" });
    await this.initialize();
    return RuntimeTurnResult.parse(
      await this.transport.request(
        "runTurn",
        {
          threadId: options.threadId,
          prompt: options.prompt,
          ...(options.outputSchema
            ? { outputSchema: options.outputSchema }
            : {}),
        },
        { signal: options.signal, onEvent: options.onEvent },
      ),
    );
  }
  async review(options: {
    prompt: string;
    outputSchema?: Record<string, unknown>;
    signal?: AbortSignal;
    onEvent?: (event: RuntimeEvent) => void | Promise<void>;
  }): Promise<TurnResult & { model: string | null }> {
    if (options.signal?.aborted)
      throw Object.assign(new Error("研究已取消"), { code: "ABORTED" });
    await this.initialize();
    const raw = await this.transport.request(
      "review",
      {
        prompt: options.prompt,
        ...(options.outputSchema ? { outputSchema: options.outputSchema } : {}),
      },
      { signal: options.signal, onEvent: options.onEvent },
    );
    const result = RuntimeTurnResult.extend({
      model: ConnectorRuntimeStatus.shape.model,
    }).parse(raw);
    return result;
  }
  async interrupt(threadId: string, turnId?: string): Promise<void> {
    await this.transport.request("interrupt", {
      threadId,
      ...(turnId ? { turnId } : {}),
    });
  }
  async stop(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      if (this.initialization) {
        await this.initialization;
        await this.transport.request("stop", {}, { timeoutMs: 15_000 });
      }
    } catch (error) {
      // An already disconnected session has no transport left to stop again.
      if (
        !(error instanceof Error) ||
        !("code" in error) ||
        error.code !== "CODEX_CONNECTOR_OFFLINE"
      )
        throw error;
    } finally {
      this.transport.release();
    }
  }
}
