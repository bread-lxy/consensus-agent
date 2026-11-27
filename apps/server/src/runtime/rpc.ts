import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createWriteStream, type WriteStream } from "node:fs";
import { StringDecoder } from "node:string_decoder";

export class RpcError extends Error {
  constructor(
    message: string,
    readonly code: string | number,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "RpcError";
  }
}
export interface RpcEvent {
  method: string;
  params: unknown;
}
export interface RpcProcessOptions {
  executable: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  requestTimeoutMs?: number;
  maxMessageBytes?: number;
  stderrPath?: string;
  onNotification?: (event: RpcEvent) => void;
  onServerRequest?: (event: RpcEvent) => unknown | Promise<unknown>;
  onClose?: (error: RpcError) => void;
}
interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/** Owns one transport. A timeout rejects that request; a broken transport rejects all requests. */
export class StdioRpcClient {
  private child: ChildProcessWithoutNullStreams | undefined;
  private sequence = 0;
  private pending = new Map<number, Pending>();
  private buffer = "";
  private decoder = new StringDecoder("utf8");
  private closed = false;
  private stopping = false;
  private diagnostics: WriteStream | undefined;
  private diagnosticBuffer = "";
  private diagnosticDecoder = new StringDecoder("utf8");
  private closePromise: Promise<void> | undefined;
  private resolveClose: (() => void) | undefined;

  constructor(private readonly options: RpcProcessOptions) {}
  get running(): boolean {
    return Boolean(this.child && !this.closed);
  }

  async start(): Promise<void> {
    if (this.child)
      throw new RpcError("RPC process already started", "ALREADY_STARTED");
    if (this.options.stderrPath) {
      this.diagnostics = createWriteStream(this.options.stderrPath, {
        flags: "a",
        mode: 0o600,
      });
      this.diagnostics.on("error", () => undefined);
    }
    this.closePromise = new Promise<void>((resolve) => {
      this.resolveClose = resolve;
    });
    await new Promise<void>((resolve, reject) => {
      const child = spawn(this.options.executable, this.options.args, {
        cwd: this.options.cwd,
        env: this.options.env,
        windowsHide: true,
        stdio: "pipe",
      });
      this.child = child;
      child.once("spawn", resolve);
      child.once("error", (cause) => {
        const error = new RpcError(
          "Cannot start the Codex executable",
          "PROCESS_START_FAILED",
          { cause: cause.message },
        );
        reject(error);
        this.fail(error);
      });
      child.stdout.on("data", (chunk: Buffer) => this.receive(chunk));
      child.stderr.on("data", (chunk: Buffer) => this.diagnostic(chunk));
      child.stdin.on("error", () =>
        this.fail(new RpcError("Codex stdin closed", "TRANSPORT_CLOSED")),
      );
      child.once("close", (code, signal) => {
        this.flushDiagnostics();
        this.resolveClose?.();
        this.fail(
          new RpcError(
            this.stopping ? "Codex stopped" : "Codex process exited",
            "PROCESS_EXIT",
            { code, signal },
          ),
        );
      });
    });
  }

  request<T = unknown>(
    method: string,
    params: unknown = {},
    timeoutMs = this.options.requestTimeoutMs ?? 30_000,
  ): Promise<T> {
    if (!this.running)
      return Promise.reject(
        new RpcError("Codex transport is not running", "NOT_RUNNING"),
      );
    const id = ++this.sequence;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new RpcError("Codex RPC timed out: " + method, "RPC_TIMEOUT", {
            method,
          }),
        );
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      try {
        this.write({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  notify(method: string, params?: unknown): void {
    this.write({ method, ...(params === undefined ? {} : { params }) });
  }

  async stop(): Promise<void> {
    if (!this.child || this.closed) return;
    this.stopping = true;
    this.child.stdin.end();
    const graceful = await Promise.race([
      this.closePromise!.then(() => true),
      new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 1500);
        timer.unref();
      }),
    ]);
    if (!graceful) {
      this.child.kill();
      await Promise.race([
        this.closePromise,
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1500);
          timer.unref();
        }),
      ]);
    }
    this.fail(new RpcError("Codex stopped", "STOPPED"));
  }

  private write(value: unknown): void {
    if (!this.running || !this.child?.stdin.writable)
      throw new RpcError("Codex transport is not writable", "TRANSPORT_CLOSED");
    this.child.stdin.write(JSON.stringify(value) + "\n");
  }

  private receive(chunk: Buffer): void {
    this.buffer += this.decoder.write(chunk);
    const limit = this.options.maxMessageBytes ?? 16 * 1024 * 1024;
    for (;;) {
      const newline = this.buffer.indexOf("\n");
      if (newline < 0) break;
      const line = this.buffer.slice(0, newline).replace(/\r$/, "");
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      if (Buffer.byteLength(line) > limit) {
        this.protocolFailure("Codex RPC message exceeded the size limit");
        return;
      }
      try {
        const message: unknown = JSON.parse(line);
        this.dispatch(message);
      } catch {
        this.protocolFailure("Codex emitted an invalid JSON-RPC message");
        return;
      }
    }
    if (Buffer.byteLength(this.buffer) > limit)
      this.protocolFailure("Codex RPC message exceeded the size limit");
  }

  private dispatch(value: unknown): void {
    if (typeof value !== "object" || value === null)
      throw new Error("Invalid message");
    const message = value as Record<string, unknown>;
    if (typeof message.method === "string") {
      const event = { method: message.method, params: message.params };
      if ("id" in message) {
        const id = message.id;
        Promise.resolve()
          .then(() => {
            if (!this.options.onServerRequest)
              throw new RpcError("Client method is not supported", -32601);
            return this.options.onServerRequest(event);
          })
          .then(
            (result) => {
              if (this.running) this.write({ id, result });
            },
            (error: unknown) => {
              if (this.running)
                this.write({
                  id,
                  error: {
                    code:
                      error instanceof RpcError &&
                      typeof error.code === "number"
                        ? error.code
                        : -32603,
                    message:
                      error instanceof Error
                        ? error.message
                        : "Client request failed",
                  },
                });
            },
          )
          .catch(() =>
            this.fail(
              new RpcError(
                "Failed to respond to Codex request",
                "TRANSPORT_CLOSED",
              ),
            ),
          );
      } else {
        this.options.onNotification?.(event);
      }
      return;
    }
    if (
      typeof message.id !== "number" ||
      (!("result" in message) && !("error" in message))
    )
      throw new Error("Invalid response");
    const pending = this.pending.get(message.id);
    if (!pending) return; // A late response to an expired request must not resolve a different request.
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error && typeof message.error === "object") {
      const error = message.error as Record<string, unknown>;
      pending.reject(
        new RpcError(
          typeof error.message === "string"
            ? error.message
            : "Codex RPC failed",
          typeof error.code === "number" ? error.code : "RPC_ERROR",
          error.data,
        ),
      );
    } else pending.resolve(message.result);
  }

  private diagnostic(chunk: Buffer): void {
    this.diagnosticBuffer += this.diagnosticDecoder.write(chunk);
    for (;;) {
      const newline = this.diagnosticBuffer.indexOf("\n");
      if (newline < 0) break;
      this.writeDiagnostic(this.diagnosticBuffer.slice(0, newline));
      this.diagnosticBuffer = this.diagnosticBuffer.slice(newline + 1);
    }
    if (this.diagnosticBuffer.length > 65536) {
      this.diagnostics?.write("[oversized diagnostic omitted]\n");
      this.diagnosticBuffer = "";
    }
  }
  private writeDiagnostic(line: string): void {
    const sensitive =
      /https?:\/\/[^/\s:@]+:[^@\s]+@|access.?token|refresh.?token|id.?token|authorization|bearer|password|secret|\bsk-[A-Za-z0-9_-]+|\beyJ[A-Za-z0-9_-]+\./i.test(
        line,
      );
    this.diagnostics?.write(
      sensitive
        ? "[diagnostic containing sensitive fields omitted]\n"
        : line + "\n",
    );
  }
  private flushDiagnostics(): void {
    if (this.diagnosticBuffer) this.writeDiagnostic(this.diagnosticBuffer);
    this.diagnosticBuffer = "";
    this.diagnostics?.end();
  }
  private protocolFailure(message: string): void {
    this.child?.kill();
    this.fail(new RpcError(message, "PROTOCOL_ERROR"));
  }
  private fail(error: RpcError): void {
    if (this.closed) return;
    this.closed = true;
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending.clear();
    this.options.onClose?.(error);
  }
}
