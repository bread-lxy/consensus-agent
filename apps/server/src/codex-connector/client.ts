import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { RuntimeStatus } from "@consensus/contracts";
import WebSocket from "ws";
import { z } from "zod";
import {
  CodexRuntime,
  type CodexRuntimeOptions,
  type RuntimeEvent,
} from "../runtime/codex.js";
import { RpcError } from "../runtime/rpc.js";
import {
  CONNECTOR_PROTOCOL_VERSION,
  ConnectorClientMessage,
  ConnectorModel,
  ConnectorRequest,
  MAX_CONNECTOR_MESSAGE_BYTES,
  type RuntimeConfiguration,
} from "./protocol.js";

export const DEFAULT_CONNECTOR_DIRECTORY =
  process.platform === "win32"
    ? "D:/AgentData/consensus-agent/codex-connector"
    : join(
        process.env.XDG_STATE_HOME ??
          join(process.env.HOME ?? "/tmp", ".local/state"),
        "consensus-agent/codex-connector",
      );
export const DEFAULT_CONNECTOR_CONFIG = join(
  DEFAULT_CONNECTOR_DIRECTORY,
  "config.json",
);

export function researchServiceOrigin(value: string): string {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !["", "/"].includes(url.pathname)
  )
    throw new Error(
      "研究服务地址必须是完整的 HTTPS 来源地址，不能包含路径或账号信息。",
    );
  return url.origin;
}
export function connectorDataPath(value: string): string {
  if (
    !isAbsolute(value) ||
    (process.platform === "win32" && !/^d:[\\/]/i.test(value))
  )
    throw new Error("连接器配置和运行数据必须使用 D 盘绝对路径。");
  return resolve(value);
}
export const ConnectorConfig = z
  .object({
    version: z.literal(1),
    server: z.string().transform(researchServiceOrigin),
    id: z.string().uuid(),
    token: z.string().min(20).max(1024),
    name: z.string().min(1).max(100),
    executable: z.string().min(1),
    dataDir: z.string().transform(connectorDataPath),
  })
  .strict();
export type ConnectorConfig = z.infer<typeof ConnectorConfig>;

async function fileExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}
export async function findCodexExecutable(explicit?: string): Promise<string> {
  if (explicit) {
    if (!isAbsolute(explicit) || !(await fileExists(explicit)))
      throw new Error("指定的 Codex 可执行文件不存在，请提供完整路径。");
    return explicit;
  }
  if (process.platform !== "win32") return "codex";
  const { stdout } = await promisify(execFile)(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "Get-AppxPackage -Name OpenAI.Codex | Sort-Object Version -Descending | Select-Object -ExpandProperty InstallLocation",
    ],
    { windowsHide: true, timeout: 15_000 },
  );
  for (const folder of stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)) {
    const candidate = join(folder, "app", "resources", "codex.exe");
    if (await fileExists(candidate)) return candidate;
  }
  throw new Error(
    "没有找到官方 Codex 应用，请安装并登录，或通过 --executable 指定官方 codex.exe。",
  );
}

async function saveJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
    mode: 0o600,
    flag: "wx",
  });
  await rename(temporary, path);
}
export async function readConnectorConfig(
  configPath = DEFAULT_CONNECTOR_CONFIG,
): Promise<ConnectorConfig> {
  return ConnectorConfig.parse(
    JSON.parse(await readFile(connectorDataPath(configPath), "utf8")),
  );
}
export async function pairConnector(options: {
  server: string;
  code: string;
  name?: string;
  executable?: string;
  configPath?: string;
  replace?: boolean;
  fetch?: typeof fetch;
}): Promise<{ id: string; configPath: string }> {
  const server = researchServiceOrigin(options.server);
  const configPath = connectorDataPath(
    options.configPath ?? DEFAULT_CONNECTOR_CONFIG,
  );
  if (!options.replace && (await fileExists(configPath)))
    throw new Error(
      "连接配置已存在。需要替换时请使用 --replace，或指定其他 --config 路径。",
    );
  const executable = await findCodexExecutable(options.executable);
  const name = z
    .string()
    .trim()
    .min(1)
    .max(100)
    .parse(options.name ?? hostname());
  const code = z.string().trim().min(20).max(1024).parse(options.code);
  const response = await (options.fetch ?? fetch)(
    new URL("/codex-connector/pair", server),
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, name }),
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    },
  );
  if (!response.ok)
    throw new Error(
      `电脑配对失败（HTTP ${response.status}），请检查连接码是否过期或已使用。`,
    );
  const credential = z
    .object({ id: z.string().uuid(), token: z.string().min(20).max(1024) })
    .parse(await response.json());
  const config = ConnectorConfig.parse({
    version: 1,
    server,
    ...credential,
    name,
    executable,
    dataDir: dirname(configPath),
  });
  await saveJson(configPath, config);
  return { id: credential.id, configPath };
}

type LocalRuntime = Pick<
  CodexRuntime,
  | "start"
  | "status"
  | "models"
  | "startThread"
  | "resumeThread"
  | "runTurn"
  | "review"
  | "interrupt"
  | "stop"
>;
export type LocalRuntimeFactory = (
  options: CodexRuntimeOptions,
) => LocalRuntime;
const Ledger = z
  .object({
    version: z.literal(1),
    threads: z.array(
      z
        .object({
          id: z.string().min(1).max(200),
          model: z.string().min(1).max(200),
        })
        .strict(),
    ),
  })
  .strict();
interface RuntimeRecord {
  runtime: LocalRuntime;
  configuration: RuntimeConfiguration;
  sequence: number;
  active?: { requestId: string; controller: AbortController };
  stopping: boolean;
}

function safeError(
  error: unknown,
  secrets: string[],
): { message: string; code?: string; details?: Record<string, unknown> } {
  let message = error instanceof Error ? error.message : "本机 Codex 执行失败";
  for (const secret of secrets)
    if (secret) message = message.replaceAll(secret, "[redacted]");
  message = message
    .replace(/Bearer\s+[A-Za-z0-9_.~-]+/gi, "Bearer [redacted]")
    .slice(0, 16_384);
  const code =
    error && typeof error === "object" && "code" in error
      ? String(error.code).slice(0, 200)
      : undefined;
  const detailKeys = [
    "statusCode",
    "httpStatus",
    "requestId",
    "providerCode",
    "providerType",
    "retryable",
    "method",
    "phase",
    "code",
    "signal",
  ];
  const rawDetails =
    error instanceof RpcError &&
    error.details &&
    typeof error.details === "object"
      ? (error.details as Record<string, unknown>)
      : undefined;
  const details: Record<string, unknown> = {};
  for (const key of detailKeys) {
    const value = rawDetails?.[key];
    if (typeof value === "string") {
      let safe = value.slice(0, 2000);
      for (const secret of secrets)
        if (secret) safe = safe.replaceAll(secret, "[redacted]");
      details[key] = safe;
    } else if (typeof value === "number" || typeof value === "boolean")
      details[key] = value;
  }
  return {
    message,
    ...(code ? { code } : {}),
    ...(Object.keys(details).length ? { details } : {}),
  };
}
function redactEvent(event: RuntimeEvent, secrets: string[]): RuntimeEvent {
  const serialized = JSON.stringify(event, (key, value) => {
    if (
      /^(authorization|apiKey|api_key|access_token|refresh_token|bearerToken|token)$/i.test(
        key,
      )
    )
      return "[redacted]";
    if (typeof value === "string") {
      let safe = value;
      for (const secret of secrets)
        if (secret) safe = safe.replaceAll(secret, "[redacted]");
      return safe;
    }
    return value;
  });
  return JSON.parse(serialized) as RuntimeEvent;
}
function publicModels(raw: Record<string, unknown>[]) {
  const values = raw.flatMap((model) => {
    const parsed = ConnectorModel.safeParse({
      id: typeof model.model === "string" ? model.model : model.id,
      ...(typeof model.displayName === "string"
        ? { displayName: model.displayName }
        : {}),
    });
    return parsed.success ? [parsed.data] : [];
  });
  return [...new Map(values.map((model) => [model.id, model])).values()].slice(
    0,
    300,
  );
}

/** One authenticated socket. All task paths and thread ownership remain local decisions. */
export class CodexConnectorSession {
  private readonly runtimes = new Map<string, RuntimeRecord>();
  private readonly seen = new Set<string>();
  private readonly ledgerLocks = new Map<string, Promise<void>>();
  private closed = false;
  constructor(
    private readonly config: ConnectorConfig,
    private readonly send: (message: ConnectorClientMessage) => void,
    private readonly runtimeFactory: LocalRuntimeFactory = (options) =>
      new CodexRuntime(options),
    private readonly turnTimeoutMs = 65 * 60_000,
  ) {}

  async receive(value: unknown): Promise<void> {
    const request = ConnectorRequest.parse(value);
    if (this.closed) throw new RpcError("电脑连接已关闭", "CONNECTOR_CLOSED");
    if (this.seen.has(request.id))
      throw new RpcError("连接器收到重复请求", "DUPLICATE_REQUEST");
    if (this.seen.size >= 10_000)
      throw new RpcError(
        "本次电脑连接请求数量已达上限，请重新连接",
        "SESSION_LIMIT",
      );
    this.seen.add(request.id);
    try {
      const result = await this.execute(request);
      if (!this.closed)
        this.send({ type: "response", id: request.id, ok: true, result });
    } catch (error) {
      const runtime = this.runtimes.get(request.runtimeId);
      const secrets = this.secrets(runtime?.configuration);
      if (!this.closed)
        this.send({
          type: "response",
          id: request.id,
          ok: false,
          error: safeError(error, secrets),
        });
    }
  }

  private secrets(configuration?: RuntimeConfiguration): string[] {
    return [
      this.config.token,
      configuration?.mcp.bearerToken ?? "",
      ...Object.values(configuration?.mcp.roleTokens ?? {}),
    ];
  }
  private ledgerPath(taskId: string) {
    return join(this.config.dataDir, "threads", `${taskId}.json`);
  }
  private async readLedger(taskId: string) {
    try {
      return Ledger.parse(
        JSON.parse(await readFile(this.ledgerPath(taskId), "utf8")),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return { version: 1 as const, threads: [] };
      throw new RpcError(
        "本机研究线程记录无法读取",
        "CHECKPOINT_MODEL_MISMATCH",
      );
    }
  }
  private async registerThread(record: RuntimeRecord, threadId: string) {
    const { taskId, model } = record.configuration;
    const previous = this.ledgerLocks.get(taskId) ?? Promise.resolve();
    const write = previous
      .catch(() => undefined)
      .then(async () => {
        const ledger = await this.readLedger(taskId);
        const known = ledger.threads.find((thread) => thread.id === threadId);
        if (known && known.model !== model)
          throw new RpcError(
            "本机研究线程模型不匹配",
            "CHECKPOINT_MODEL_MISMATCH",
          );
        if (!known) {
          ledger.threads.push({ id: threadId, model });
          await saveJson(this.ledgerPath(taskId), ledger);
        }
      });
    this.ledgerLocks.set(taskId, write);
    try {
      await write;
    } finally {
      if (this.ledgerLocks.get(taskId) === write)
        this.ledgerLocks.delete(taskId);
    }
  }
  private async assertThread(record: RuntimeRecord, threadId: string) {
    const ledger = await this.readLedger(record.configuration.taskId);
    if (
      !ledger.threads.some(
        (thread) =>
          thread.id === threadId && thread.model === record.configuration.model,
      )
    )
      throw new RpcError(
        "该线程不属于本机记录的当前研究任务和模型，请创建新的研究线程",
        "CHECKPOINT_MODEL_MISMATCH",
      );
  }
  private async execute(request: ConnectorRequest): Promise<unknown> {
    if (request.method === "create") {
      if (this.runtimes.has(request.runtimeId))
        throw new RpcError("研究执行器已存在", "RUNTIME_EXISTS");
      if (this.runtimes.size >= 8)
        throw new RpcError("本机研究并发数量已达上限", "RUNTIME_LIMIT");
      const configuration = request.params;
      if (new URL(configuration.mcp.url).origin !== this.config.server)
        throw new RpcError(
          "研究工具地址与已配对服务不一致",
          "UNTRUSTED_MCP_ORIGIN",
        );
      const record = {
        configuration,
        sequence: 0,
        stopping: false,
      } as RuntimeRecord;
      const cwd = join(this.config.dataDir, "runs", configuration.taskId);
      record.runtime = this.runtimeFactory({
        executable: this.config.executable,
        dataDir: join(cwd, "runtime"),
        cwd,
        model: configuration.model,
        mcp: configuration.mcp,
        allowedMcpOrigin: this.config.server,
        requestTimeoutMs: 120_000,
        inactivityTimeoutMs: 10 * 60_000,
        onEvent: (event) => {
          if (this.closed) return;
          this.send({
            type: "event",
            runtimeId: request.runtimeId,
            ...(record.active ? { requestId: record.active.requestId } : {}),
            sequence: ++record.sequence,
            event: redactEvent(event, this.secrets(configuration)),
          });
        },
      });
      this.runtimes.set(request.runtimeId, record);
      return { created: true };
    }
    const record = this.runtimes.get(request.runtimeId);
    if (!record) {
      if (request.method === "stop") return { stopped: true };
      throw new RpcError("本机研究执行器不存在", "RUNTIME_NOT_FOUND");
    }
    if (request.method === "interrupt") {
      if (
        request.params.requestId &&
        record.active?.requestId === request.params.requestId
      ) {
        record.active.controller.abort(new RpcError("研究已取消", "ABORTED"));
        return { interrupted: true };
      }
      if (request.params.threadId) {
        await this.assertThread(record, request.params.threadId);
        try {
          await record.runtime.interrupt(
            request.params.threadId,
            request.params.turnId,
          );
        } catch (error) {
          if (!(error instanceof RpcError && error.code === "NO_ACTIVE_TURN"))
            throw error;
        }
        return { interrupted: true };
      }
      return { interrupted: false };
    }
    if (request.method === "stop") {
      record.stopping = true;
      record.active?.controller.abort(
        new RpcError("研究执行器已停止", "ABORTED"),
      );
      await record.runtime.stop();
      this.runtimes.delete(request.runtimeId);
      return { stopped: true };
    }
    if (record.stopping)
      throw new RpcError("研究执行器正在停止", "RUNTIME_STOPPING");
    switch (request.method) {
      case "start":
        return record.runtime.start();
      case "status":
        return record.runtime.status();
      case "models":
        return publicModels(await record.runtime.models());
      case "startThread": {
        const result = await record.runtime.startThread(request.params.options);
        await this.registerThread(record, result.threadId);
        return result;
      }
      case "resumeThread": {
        await this.assertThread(record, request.params.threadId);
        return record.runtime.resumeThread(
          request.params.threadId,
          request.params.options,
        );
      }
      case "runTurn":
      case "review": {
        if (record.active)
          throw new RpcError("研究执行器已有正在进行的回合", "TURN_ACTIVE");
        const active = {
          requestId: request.id,
          controller: new AbortController(),
        };
        // Register before awaiting disk access so a concurrent cancellation reaches this request.
        record.active = active;
        const timer = setTimeout(
          () =>
            active.controller.abort(
              new RpcError("本机研究回合超时", "TURN_TIMEOUT"),
            ),
          this.turnTimeoutMs,
        );
        timer.unref();
        try {
          let result: Awaited<ReturnType<LocalRuntime["runTurn"]>>;
          if (request.method === "runTurn") {
            await this.assertThread(record, request.params.threadId);
            active.controller.signal.throwIfAborted();
            result = await record.runtime.runTurn({
              ...request.params,
              signal: active.controller.signal,
            });
          } else {
            active.controller.signal.throwIfAborted();
            result = await record.runtime.review({
              ...request.params,
              signal: active.controller.signal,
            });
            await this.registerThread(record, result.threadId);
          }
          return result;
        } finally {
          clearTimeout(timer);
          if (record.active === active) record.active = undefined;
        }
      }
    }
  }
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const record of this.runtimes.values()) {
      record.stopping = true;
      record.active?.controller.abort(
        new RpcError("电脑与研究服务的连接已断开", "CONNECTOR_DISCONNECTED"),
      );
    }
    await Promise.allSettled(
      [...this.runtimes.values()].map((record) => record.runtime.stop()),
    );
    this.runtimes.clear();
  }
}

export interface ConnectorRunOptions {
  signal?: AbortSignal;
  runtimeFactory?: LocalRuntimeFactory;
  onStatus?: (status: {
    state: "connecting" | "connected" | "disconnected";
    message: string;
  }) => void;
  socketFactory?: (url: string, options: WebSocket.ClientOptions) => WebSocket;
  reconnectDelayMs?: number;
}
class AuthenticationError extends Error {}
export async function runConnector(
  configuration: ConnectorConfig,
  options: ConnectorRunOptions = {},
): Promise<void> {
  const config = ConnectorConfig.parse(configuration);
  const runtimeFactory =
    options.runtimeFactory ?? ((value) => new CodexRuntime(value));
  const control = runtimeFactory({
    executable: config.executable,
    dataDir: join(config.dataDir, "control", "runtime"),
    cwd: join(config.dataDir, "control"),
    requestTimeoutMs: 60_000,
  });
  let attempt = 0;
  try {
    while (!options.signal?.aborted) {
      options.onStatus?.({ state: "connecting", message: "正在连接研究服务" });
      try {
        await connectOnce(config, control, options, runtimeFactory);
        attempt = 0;
      } catch (error) {
        if (options.signal?.aborted) break;
        if (error instanceof AuthenticationError) throw error;
        options.onStatus?.({
          state: "disconnected",
          message: safeError(error, [config.token]).message,
        });
        attempt += 1;
      }
      if (options.signal?.aborted) break;
      const pause = Math.min(
        30_000,
        (options.reconnectDelayMs ?? 1000) * 2 ** Math.min(attempt, 5),
      );
      try {
        await delay(pause, undefined, { signal: options.signal });
      } catch {
        if (options.signal?.aborted) break;
      }
    }
  } finally {
    await control.stop();
  }
}

async function connectOnce(
  config: ConnectorConfig,
  control: LocalRuntime,
  options: ConnectorRunOptions,
  runtimeFactory: LocalRuntimeFactory,
): Promise<void> {
  const url = new URL("/codex-connector/socket", config.server);
  url.protocol = "wss:";
  const socket = options.socketFactory
    ? options.socketFactory(url.href, {
        headers: { Authorization: `Bearer ${config.token}` },
        maxPayload: MAX_CONNECTOR_MESSAGE_BYTES,
      })
    : new WebSocket(url, {
        headers: { Authorization: `Bearer ${config.token}` },
        maxPayload: MAX_CONNECTOR_MESSAGE_BYTES,
        handshakeTimeout: 20_000,
        followRedirects: false,
      });
  const send = (message: ConnectorClientMessage) => {
    if (socket.readyState !== WebSocket.OPEN)
      throw new RpcError("电脑连接已断开", "CONNECTOR_DISCONNECTED");
    const text = JSON.stringify(ConnectorClientMessage.parse(message));
    if (Buffer.byteLength(text) > MAX_CONNECTOR_MESSAGE_BYTES)
      throw new RpcError(
        "研究事件超过连接器消息大小限制",
        "CONNECTOR_MESSAGE_LIMIT",
      );
    socket.send(text);
  };
  const session = new CodexConnectorSession(config, send, runtimeFactory);
  let heartbeat: NodeJS.Timeout | undefined;
  let helloPending = false;
  const announce = async () => {
    if (helloPending || socket.readyState !== WebSocket.OPEN) return;
    helloPending = true;
    try {
      let status: RuntimeStatus;
      let models: z.infer<typeof ConnectorModel>[] = [];
      try {
        status = await control.start();
        if (status.authenticated) models = publicModels(await control.models());
      } catch (error) {
        status = {
          ready: false,
          authenticated: false,
          model: null,
          version: null,
          message: safeError(error, [config.token]).message,
        };
      }
      if (socket.readyState === WebSocket.OPEN)
        send({
          type: "hello",
          protocolVersion: CONNECTOR_PROTOCOL_VERSION,
          deviceName: config.name,
          status,
          models,
        });
    } finally {
      helloPending = false;
    }
  };
  let connectionError: Error | undefined;
  const abort = () => {
    socket.close(1000, "Connector stopped");
    setTimeout(() => socket.terminate(), 1000).unref();
  };
  try {
    await new Promise<void>((resolveDone, reject) => {
      socket.once("open", () => {
        send({
          type: "hello",
          protocolVersion: CONNECTOR_PROTOCOL_VERSION,
          deviceName: config.name,
          status: {
            ready: false,
            authenticated: false,
            model: null,
            version: null,
            message: "正在读取本机 Codex 登录状态",
          },
          models: [],
        });
        options.onStatus?.({ state: "connected", message: "已连接研究服务" });
        void announce().catch((error) => {
          connectionError = error;
          socket.close(1011);
        });
        heartbeat = setInterval(() => {
          void announce().catch((error) => {
            connectionError = error;
            socket.close(1011);
          });
        }, 30_000);
        heartbeat.unref();
      });
      socket.on("message", (data, isBinary) => {
        if (isBinary) {
          connectionError = new Error("研究服务发送了无效的二进制消息");
          socket.close(1008);
          return;
        }
        let value: unknown;
        try {
          value = JSON.parse(data.toString());
          ConnectorRequest.parse(value);
        } catch {
          connectionError = new Error("研究服务发送了无效的连接器请求");
          socket.close(1008);
          return;
        }
        void session.receive(value).catch((error) => {
          connectionError = error;
          socket.close(1008);
        });
      });
      socket.once("unexpected-response", (_request, response) => {
        connectionError =
          response.statusCode === 401 || response.statusCode === 403
            ? new AuthenticationError(
                "电脑连接授权已失效，请从网页重新生成连接码并配对。",
              )
            : new Error(`研究服务拒绝电脑连接（HTTP ${response.statusCode}）`);
        response.resume();
        socket.terminate();
      });
      socket.on("error", (error) => {
        connectionError ??= error;
      });
      socket.once("close", () =>
        connectionError ? reject(connectionError) : resolveDone(),
      );
      options.signal?.addEventListener("abort", abort, { once: true });
      if (options.signal?.aborted) abort();
    });
  } finally {
    clearInterval(heartbeat);
    options.signal?.removeEventListener("abort", abort);
    await session.close();
    if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
  }
}
