import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import type { RuntimeStatus } from "@consensus/contracts";
import type { RawData, WebSocket } from "ws";
import type { Repository } from "../db/repository.js";
import type { BuiltinModel } from "../model-registry.js";
import type { RuntimeEvent } from "../runtime/codex.js";
import {
  ConnectorClientMessage,
  type ConnectorMethod,
  ConnectorRequest,
  MAX_CONNECTOR_MESSAGE_BYTES,
  RuntimeConfiguration,
} from "./protocol.js";
import {
  RemoteCodexRuntime,
  type RemoteRequestOptions,
} from "./remote-runtime.js";

type Store = Pick<Repository, "getSetting" | "setSetting" | "withLock">;
interface DeviceRecord {
  id: string;
  ownerId: string;
  name: string;
  tokenHash: string;
  createdAt: string;
  revokedAt: string | null;
}
interface PairingRecord {
  ownerId: string;
  expiresAt: string;
  consumedAt: string | null;
}
export interface ConnectorIdentity {
  id: string;
  ownerId: string;
  tokenHash: string;
}
interface PendingRequest {
  runtimeId: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  cleanup: () => void;
  onEvent?: RemoteRequestOptions["onEvent"];
  aborting?: boolean;
}
interface RuntimeRecord {
  id: string;
  connectorId: string;
  ownerId: string;
  configuration: RuntimeConfiguration;
  onEvent?: (event: RuntimeEvent) => void | Promise<void>;
  sequence: number;
}
interface Connection {
  identity: ConnectorIdentity;
  socket: WebSocket;
  hello: boolean;
  name: string;
  disconnected: boolean;
  status: RuntimeStatus | null;
  models: Array<{ id: string; displayName?: string }>;
  lastSeenAt: string;
  lastPong: number;
  pending: Map<string, PendingRequest>;
  tail: Promise<void>;
  heartbeat: NodeJS.Timeout;
  helloTimer: NodeJS.Timeout;
}
export class ConnectorError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly statusCode = 503,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "ConnectorError";
  }
}
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const deviceKey = (id: string) => `codex-connector:device:${id}`;
const ownerKey = (id: string) => `codex-connector:owner:${id}`;
const pairKey = (codeHash: string) => `codex-connector:pair:${codeHash}`;
const settingsLock = "codex-connector:configuration";
const offline = () =>
  new ConnectorError(
    "本机 Codex 连接已断开，研究进度已保留，请连接后继续。",
    "CODEX_CONNECTOR_OFFLINE",
  );

/** Account-scoped outbound device connections; cloud research data never leaves its repository. */
export class CodexConnectorBroker {
  private connections = new Map<string, Connection>();
  private runtimes = new Map<string, RuntimeRecord>();
  private closed = false;
  constructor(
    private readonly repo: Store,
    private readonly options: {
      now?: () => number;
      requestTimeoutMs?: number;
      turnTimeoutMs?: number;
      heartbeatMs?: number;
      cancelTimeoutMs?: number;
    } = {},
  ) {}
  private now() {
    return this.options.now?.() ?? Date.now();
  }

  async createPairing(ownerId: string) {
    if (this.closed) throw offline();
    return this.repo.withLock(settingsLock, async () => {
      const previous = await this.repo.getSetting<string>(
        `codex-connector:pending:${ownerId}`,
      );
      if (previous) await this.repo.setSetting(pairKey(previous), null);
      const code = randomBytes(24).toString("base64url");
      const expiresAt = new Date(this.now() + 10 * 60_000).toISOString();
      const codeHash = hash(code);
      await this.repo.setSetting(pairKey(codeHash), {
        ownerId,
        expiresAt,
        consumedAt: null,
      } satisfies PairingRecord);
      await this.repo.setSetting(
        `codex-connector:pending:${ownerId}`,
        codeHash,
      );
      return { code, expiresAt };
    });
  }
  async pair(code: string, name = "本机 Codex") {
    return this.repo.withLock(settingsLock, async () => {
      const key = pairKey(hash(code));
      const pairing = await this.repo.getSetting<PairingRecord>(key);
      if (
        !pairing ||
        pairing.consumedAt ||
        Date.parse(pairing.expiresAt) <= this.now()
      )
        throw new ConnectorError(
          "连接码无效或已过期，请在模型设置中生成新的连接码。",
          "INVALID_PAIRING_CODE",
          401,
        );
      // Consume before issuing a credential. An interrupted exchange requires a new code.
      await this.repo.setSetting(key, {
        ...pairing,
        consumedAt: new Date(this.now()).toISOString(),
      });
      const id = randomUUID();
      const token = `${id}.${randomBytes(32).toString("base64url")}`;
      const record: DeviceRecord = {
        id,
        ownerId: pairing.ownerId,
        name,
        tokenHash: hash(token),
        createdAt: new Date(this.now()).toISOString(),
        revokedAt: null,
      };
      await this.repo.setSetting(deviceKey(id), record);
      const ids =
        (await this.repo.getSetting<string[]>(ownerKey(pairing.ownerId))) ?? [];
      await this.repo.setSetting(ownerKey(pairing.ownerId), [...ids, id]);
      return { id, token };
    });
  }
  async authenticate(token: string | undefined): Promise<ConnectorIdentity> {
    if (this.closed) throw offline();
    const match = token?.match(/^([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/i);
    const device = match?.[1]
      ? await this.repo.getSetting<DeviceRecord>(deviceKey(match[1]))
      : null;
    const actual = Buffer.from(hash(token ?? ""));
    const expected = Buffer.from(device?.tokenHash ?? "0".repeat(64));
    if (
      !device ||
      device.revokedAt ||
      actual.length !== expected.length ||
      !timingSafeEqual(actual, expected)
    )
      throw new ConnectorError(
        "本机连接器凭证无效或已撤销。",
        "CONNECTOR_UNAUTHORIZED",
        401,
      );
    return {
      id: device.id,
      ownerId: device.ownerId,
      tokenHash: device.tokenHash,
    };
  }
  async revoke(ownerId: string, id: string) {
    await this.repo.withLock(settingsLock, async () => {
      const device = await this.repo.getSetting<DeviceRecord>(deviceKey(id));
      if (!device || device.ownerId !== ownerId)
        throw new ConnectorError("连接器不存在。", "CONNECTOR_NOT_FOUND", 404);
      await this.repo.setSetting(deviceKey(id), {
        ...device,
        revokedAt: new Date(this.now()).toISOString(),
      });
      const connection = this.connections.get(id);
      if (connection)
        this.disconnect(
          connection,
          new ConnectorError(
            "本机连接器授权已撤销。",
            "CONNECTOR_REVOKED",
            401,
          ),
          1008,
        );
    });
    return { revoked: true };
  }
  async status(ownerId: string) {
    const ids = (await this.repo.getSetting<string[]>(ownerKey(ownerId))) ?? [];
    const records = await Promise.all(
      ids.map((id) => this.repo.getSetting<DeviceRecord>(deviceKey(id))),
    );
    return {
      connectors: records
        .filter((item): item is DeviceRecord =>
          Boolean(item && item.ownerId === ownerId && !item.revokedAt),
        )
        .map((device) => {
          const connection = this.connections.get(device.id);
          const online = Boolean(
            connection?.hello && connection.socket.readyState === 1,
          );
          return {
            id: device.id,
            name: connection?.name ?? device.name,
            online,
            authenticated: online && Boolean(connection?.status?.authenticated),
            models: online ? (connection?.models ?? []) : [],
            lastSeenAt: connection?.lastSeenAt ?? null,
            statusMessage: online
              ? (connection?.status?.message ?? "已连接")
              : "本机连接器离线，启动本机服务后可继续研究。",
          };
        }),
    };
  }
  async models(ownerId: string): Promise<BuiltinModel[]> {
    const { connectors } = await this.status(ownerId);
    return connectors.flatMap((device) => {
      const connection = this.connections.get(device.id);
      if (!device.online || !device.authenticated || !connection?.status?.ready)
        return [];
      return device.models.map((model) => ({
        id: model.id,
        displayName: model.displayName ?? model.id,
        providerId: `codex:${device.id}`,
        providerName: `本机 Codex · ${device.name}`,
        hasApiKey: true,
        capabilities: {
          streaming: true,
          toolCalling: true,
          longContext: true,
          reasoning: true,
        },
      }));
    });
  }
  async assertSelectable(ownerId: string, providerId: string, model: string) {
    const id = providerId.startsWith("codex:") ? providerId.slice(6) : "";
    const device = id
      ? await this.repo.getSetting<DeviceRecord>(deviceKey(id))
      : null;
    if (!device || device.ownerId !== ownerId || device.revokedAt)
      throw new ConnectorError(
        "所选本机连接器不属于当前账户或已撤销。",
        "CONNECTOR_NOT_FOUND",
        422,
      );
    const connection = this.connections.get(id);
    if (!connection?.hello || connection.socket.readyState !== 1)
      throw offline();
    if (!connection.status?.authenticated || !connection.status.ready)
      throw new ConnectorError(
        connection.status?.message ?? "请先在本机完成 Codex 登录。",
        "CODEX_LOGIN_REQUIRED",
        422,
      );
    if (!connection.models.some((item) => item.id === model))
      throw new ConnectorError(
        "当前本机账号没有所选模型，请刷新模型目录。",
        "CODEX_MODEL_UNAVAILABLE",
        422,
      );
  }
  async createRuntime(
    ownerId: string,
    providerId: string,
    configuration: RuntimeConfiguration,
    onEvent?: (event: RuntimeEvent) => void | Promise<void>,
  ) {
    const parsed = RuntimeConfiguration.parse(configuration);
    await this.assertSelectable(ownerId, providerId, parsed.model);
    const connectorId = providerId.slice(6);
    const runtime: RuntimeRecord = {
      id: randomUUID(),
      connectorId,
      ownerId,
      configuration: parsed,
      onEvent,
      sequence: 0,
    };
    this.runtimes.set(runtime.id, runtime);
    return new RemoteCodexRuntime(
      {
        request: (method, params, options) =>
          this.request(runtime, method, params, options),
        release: () => this.release(runtime.id),
      },
      parsed,
      providerId,
    );
  }

  /** Installed synchronously after the authenticated upgrade so no early hello is lost. */
  attach(identity: ConnectorIdentity, socket: WebSocket) {
    if (this.closed) {
      socket.close(1012, "Server closing");
      return;
    }
    const previous = this.connections.get(identity.id);
    if (previous)
      this.disconnect(
        previous,
        new ConnectorError(
          "本机连接器已重新连接，请从保存的研究状态继续。",
          "CONNECTOR_REPLACED",
        ),
      );
    const connection: Connection = {
      identity,
      socket,
      hello: false,
      disconnected: false,
      name: "本机 Codex",
      status: null,
      models: [],
      lastSeenAt: new Date(this.now()).toISOString(),
      lastPong: this.now(),
      pending: new Map(),
      tail: Promise.resolve(),
      heartbeat: setInterval(() => {
        if (this.now() - connection.lastPong > 60_000) {
          this.disconnect(connection, offline());
          return;
        }
        if (socket.readyState === 1) socket.ping();
      }, this.options.heartbeatMs ?? 20_000),
      helloTimer: setTimeout(
        () =>
          this.disconnect(
            connection,
            new ConnectorError(
              "本机连接器没有及时报告登录状态。",
              "CONNECTOR_HELLO_TIMEOUT",
            ),
          ),
        60_000,
      ),
    };
    connection.heartbeat.unref();
    connection.helloTimer.unref();
    this.connections.set(identity.id, connection);
    connection.tail = this.repo
      .getSetting<DeviceRecord>(deviceKey(identity.id))
      .then((device) => {
        if (
          !device ||
          device.revokedAt ||
          device.ownerId !== identity.ownerId ||
          device.tokenHash !== identity.tokenHash
        )
          throw new ConnectorError(
            "本机连接器授权已撤销。",
            "CONNECTOR_REVOKED",
            401,
          );
      });
    socket.on("pong", () => {
      connection.lastPong = this.now();
    });
    socket.on("message", (data: RawData, isBinary: boolean) => {
      connection.tail = connection.tail
        .then(async () => {
          if (this.connections.get(identity.id) !== connection) return;
          const payload = Array.isArray(data)
            ? Buffer.concat(data)
            : Buffer.isBuffer(data)
              ? data
              : Buffer.from(data);
          if (isBinary || payload.length > MAX_CONNECTOR_MESSAGE_BYTES)
            throw new ConnectorError(
              "连接器消息超出协议限制。",
              "CONNECTOR_PROTOCOL_ERROR",
            );
          const message = ConnectorClientMessage.parse(
            JSON.parse(payload.toString("utf8")),
          );
          await this.receive(connection, message);
        })
        .catch((error) =>
          this.disconnect(
            connection,
            error instanceof Error ? error : new Error(String(error)),
            1008,
          ),
        );
    });
    socket.on("error", () => this.disconnect(connection, offline()));
    socket.on("close", () => this.disconnect(connection, offline()));
    void connection.tail.catch((error) =>
      this.disconnect(
        connection,
        error instanceof Error ? error : new Error(String(error)),
        1008,
      ),
    );
  }
  private async receive(
    connection: Connection,
    message: ConnectorClientMessage,
  ) {
    connection.lastSeenAt = new Date(this.now()).toISOString();
    if (message.type === "hello") {
      if (
        new Set(message.models.map((item) => item.id)).size !==
        message.models.length
      )
        throw new ConnectorError(
          "模型目录包含重复标识。",
          "CONNECTOR_PROTOCOL_ERROR",
        );
      connection.hello = true;
      connection.name = message.deviceName;
      connection.status = message.status;
      connection.models = message.models;
      clearTimeout(connection.helloTimer);
      return;
    }
    if (!connection.hello)
      throw new ConnectorError(
        "连接器尚未报告登录状态。",
        "CONNECTOR_PROTOCOL_ERROR",
      );
    if (message.type === "response") {
      const pending = connection.pending.get(message.id);
      if (!pending) return;
      connection.pending.delete(message.id);
      clearTimeout(pending.timer);
      pending.cleanup();
      if (message.ok) pending.resolve(message.result);
      else {
        const error = message.error;
        if (!error)
          throw new ConnectorError(
            "连接器缺少错误原因。",
            "CONNECTOR_PROTOCOL_ERROR",
          );
        const runtime = this.runtimes.get(pending.runtimeId);
        const safe = runtime ? this.redact(runtime, error) : error;
        pending.reject(
          new ConnectorError(
            safe.message,
            safe.code ?? "CODEX_RUNTIME_ERROR",
            503,
            safe.details,
          ),
        );
      }
      return;
    }
    const runtime = this.runtimes.get(message.runtimeId);
    if (
      !runtime ||
      runtime.connectorId !== connection.identity.id ||
      runtime.ownerId !== connection.identity.ownerId
    )
      throw new ConnectorError(
        "连接器事件不属于当前账户和运行会话。",
        "CONNECTOR_PROTOCOL_ERROR",
      );
    if (message.sequence <= runtime.sequence) return; // Stable sequence makes retransmission idempotent.
    if (message.sequence !== runtime.sequence + 1)
      throw new ConnectorError(
        "连接器事件出现缺失，研究已暂停以保护执行记录。",
        "CONNECTOR_EVENT_GAP",
      );
    const pending = message.requestId
      ? connection.pending.get(message.requestId)
      : undefined;
    if (pending && pending.runtimeId !== runtime.id)
      throw new ConnectorError(
        "连接器事件与执行请求不匹配。",
        "CONNECTOR_PROTOCOL_ERROR",
      );
    const event = this.redact(runtime, message.event) as RuntimeEvent;
    await runtime.onEvent?.(event);
    await pending?.onEvent?.(event);
    runtime.sequence = message.sequence;
  }
  private redact<T>(runtime: RuntimeRecord, value: T): T {
    let text = JSON.stringify(value);
    for (const secret of [
      runtime.configuration.mcp.bearerToken,
      ...Object.values(runtime.configuration.mcp.roleTokens ?? {}),
    ])
      if (secret) text = text.replaceAll(secret, "[REDACTED]");
    return JSON.parse(text) as T;
  }
  private request(
    runtime: RuntimeRecord,
    method: ConnectorMethod,
    params: unknown,
    options: RemoteRequestOptions = {},
  ): Promise<unknown> {
    const connection = this.connections.get(runtime.connectorId);
    if (
      !connection?.hello ||
      connection.identity.ownerId !== runtime.ownerId ||
      connection.socket.readyState !== 1 ||
      !this.runtimes.has(runtime.id)
    )
      return Promise.reject(offline());
    if (options.signal?.aborted)
      return Promise.reject(
        new ConnectorError(
          options.signal.reason instanceof Error
            ? options.signal.reason.message
            : "研究已取消",
          "ABORTED",
          499,
        ),
      );
    const id = randomUUID();
    const message = ConnectorRequest.parse({
      type: "request",
      id,
      runtimeId: runtime.id,
      method,
      params,
    });
    const text = JSON.stringify(message);
    if (Buffer.byteLength(text) > MAX_CONNECTOR_MESSAGE_BYTES)
      return Promise.reject(
        new ConnectorError(
          "研究上下文超出本机连接器消息大小限制。",
          "CONNECTOR_MESSAGE_TOO_LARGE",
          413,
        ),
      );
    return new Promise((resolve, reject) => {
      const abort = () => {
        const pending = connection.pending.get(id);
        if (!pending || pending.aborting) return;
        pending.aborting = true;
        clearTimeout(pending.timer);
        // Keep callbacks and the original promise until Codex confirms turn termination.
        pending.timer = setTimeout(
          () => {
            if (!connection.pending.has(id)) return;
            this.disconnect(
              connection,
              new ConnectorError(
                "本机 Codex 未在期限内确认停止，连接已关闭。",
                "TURN_CANCEL_TIMEOUT",
              ),
            );
          },
          Math.min(this.options.cancelTimeoutMs ?? 15_000, 15_000),
        );
        pending.timer.unref();
        void this.request(
          runtime,
          "interrupt",
          { requestId: id },
          { timeoutMs: 15_000 },
        ).catch(() =>
          this.disconnect(
            connection,
            new ConnectorError(
              "无法确认本机 Codex 已停止，连接已关闭。",
              "TURN_CANCEL_TIMEOUT",
            ),
          ),
        );
      };
      const timeoutMs =
        options.timeoutMs ??
        (["runTurn", "review"].includes(method)
          ? (this.options.turnTimeoutMs ?? 65 * 60_000)
          : (this.options.requestTimeoutMs ?? 60_000));
      const timer = setTimeout(() => {
        const pending = connection.pending.get(id);
        if (!pending) return;
        connection.pending.delete(id);
        pending.cleanup();
        reject(
          new ConnectorError(
            "本机 Codex 执行请求超时，研究进度已保留。",
            "CODEX_CONNECTOR_TIMEOUT",
          ),
        );
        if (method === "runTurn" || method === "review")
          void this.request(
            runtime,
            "interrupt",
            { requestId: id },
            { timeoutMs: 15_000 },
          ).catch(() => this.disconnect(connection, offline()));
      }, timeoutMs);
      timer.unref();
      connection.pending.set(id, {
        runtimeId: runtime.id,
        resolve,
        reject,
        timer,
        cleanup: () => options.signal?.removeEventListener("abort", abort),
        onEvent: options.onEvent,
      });
      options.signal?.addEventListener("abort", abort, { once: true });
      connection.socket.send(text, (error) => {
        if (error) this.disconnect(connection, offline());
      });
    });
  }
  private release(runtimeId: string) {
    const runtime = this.runtimes.get(runtimeId);
    if (!runtime) return;
    const connection = this.connections.get(runtime.connectorId);
    for (const [id, pending] of connection?.pending ?? [])
      if (pending.runtimeId === runtimeId) {
        connection?.pending.delete(id);
        clearTimeout(pending.timer);
        pending.cleanup();
        pending.reject(
          new ConnectorError("研究运行会话已关闭。", "CODEX_RUNTIME_STOPPED"),
        );
      }
    this.runtimes.delete(runtimeId);
  }
  private disconnect(connection: Connection, error: Error, code = 1011) {
    if (connection.disconnected) return;
    connection.disconnected = true;
    clearInterval(connection.heartbeat);
    clearTimeout(connection.helloTimer);
    if (this.connections.get(connection.identity.id) === connection)
      this.connections.delete(connection.identity.id);
    for (const pending of connection.pending.values()) {
      clearTimeout(pending.timer);
      pending.cleanup();
      pending.reject(error);
    }
    connection.pending.clear();
    for (const [id, runtime] of this.runtimes)
      if (runtime.connectorId === connection.identity.id)
        this.runtimes.delete(id);
    if (connection.socket.readyState === 1)
      connection.socket.close(code, "Connector disconnected");
    else if (connection.socket.readyState === 0) connection.socket.terminate();
  }
  async close() {
    this.closed = true;
    for (const connection of [...this.connections.values()])
      this.disconnect(
        connection,
        new ConnectorError("研究服务正在重启。", "CONNECTOR_SERVER_CLOSING"),
        1012,
      );
  }
}
