import {
  createHash,
  createPrivateKey,
  createPublicKey,
  hkdfSync,
  randomUUID,
  sign,
} from "node:crypto";
import { PassThrough } from "node:stream";
import { WebSocket } from "ws";
import { z } from "zod";
import type { ExecutionSession } from "./execution.js";

export const evolutionProtocol = "consensus-evolution/2";
export const hyperagentsCommit = "59a68f672dfb92c74aeb7e61535d776fb36e172d";
const healthSchema = z.object({
  status: z.literal("ready"),
  protocol: z.literal(evolutionProtocol),
  upstreamCommit: z.literal(hyperagentsCommit),
  isolated: z.literal(true),
  busy: z.boolean(),
});

export class EvolutionSigner {
  private readonly key;
  readonly publicKey: { protocol: string; key: string };
  constructor(secret: string) {
    // Domain separation gives execution tickets their own key without copying a
    // model credential or the server secret to the runner.
    const seed = hkdfSync("sha256", secret, "", evolutionProtocol, 32);
    this.key = createPrivateKey({
      key: Buffer.concat([
        Buffer.from("302e020100300506032b657004220420", "hex"),
        Buffer.from(seed),
      ]),
      type: "pkcs8",
      format: "der",
    });
    this.publicKey = {
      protocol: evolutionProtocol,
      key: createPublicKey(this.key).export({ format: "jwk" }).x!,
    };
  }
  ticket(input: string, audience: string, timeoutMs: number) {
    const now = Math.floor(Date.now() / 1000);
    const payload = Buffer.from(
      JSON.stringify({
        protocol: evolutionProtocol,
        id: randomUUID(),
        iat: now,
        exp: now + 120,
        aud: audience,
        timeoutMs,
        sha256: createHash("sha256").update(input).digest("hex"),
      }),
    ).toString("base64url");
    return (
      payload +
      "." +
      sign(null, Buffer.from(payload), this.key).toString("base64url")
    );
  }
}

export class CloudEvolutionRunner {
  readonly url: string;
  private pending?: Promise<void>;
  private checkedAt = 0;
  private readiness: {
    available: boolean;
    message: string;
    executionState: "starting" | "ready" | "unavailable";
  } = {
    available: false,
    executionState: "starting",
    message: "云端自进化服务正在启动，请稍后重试。",
  };
  constructor(
    url: string,
    private readonly signer: EvolutionSigner,
  ) {
    const parsed = new URL(url);
    const localTest =
      process.env.NODE_ENV === "test" &&
      parsed.protocol === "http:" &&
      ["127.0.0.1", "localhost"].includes(parsed.hostname);
    if (
      (!localTest && parsed.protocol !== "https:") ||
      parsed.origin !== url ||
      parsed.username ||
      parsed.password
    )
      throw new Error("EVOLUTION_RUNNER_URL 必须是完整的 HTTPS 服务地址");
    this.url = url;
  }
  async status() {
    if (
      !this.pending &&
      Date.now() - this.checkedAt > (this.readiness.available ? 30000 : 5000)
    ) {
      this.pending = this.check().finally(() => {
        this.pending = undefined;
        this.checkedAt = Date.now();
      });
    }
    if (this.pending) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        this.pending,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 1500);
        }),
      ]);
      clearTimeout(timer);
    }
    return this.readiness;
  }
  private async check() {
    try {
      const response = await fetch(this.url + "/health", {
        signal: AbortSignal.timeout(90000),
        redirect: "error",
      });
      if (!response.ok) throw new Error("Cloud execution health check failed");
      const text = await response.text();
      if (text.length > 4096)
        throw new Error("Invalid cloud execution health response");
      healthSchema.parse(JSON.parse(text));
      this.readiness = {
        available: true,
        executionState: "ready",
        message: "云端自进化服务已就绪。",
      };
    } catch {
      this.readiness = {
        available: false,
        executionState: "unavailable",
        message: "云端自进化服务暂时无法连接，请稍后重试。",
      };
    }
  }
  async open(
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<ExecutionSession> {
    signal.throwIfAborted();
    const address = new URL("/execute", this.url);
    address.protocol = address.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(address, {
      maxPayload: 4 * 1024 * 1024,
      perMessageDeflate: false,
      handshakeTimeout: 90000,
      followRedirects: false,
    });
    const stream = new PassThrough();
    stream.on("error", () => undefined);
    stream.on("drain", () => socket.resume());
    let completed = false;
    const abort = () => socket.terminate();
    signal.addEventListener("abort", abort, { once: true });
    const completion = new Promise<void>((resolve, reject) => {
      socket.on("message", (data, binary) => {
        try {
          if (completed)
            throw new Error("Cloud runner sent output after completion");
          if (binary) {
            // The trusted runner always forwards candidate output as binary.
            // A candidate cannot forge a text-frame completion acknowledgement.
            if (!stream.write(data)) socket.pause();
            return;
          }
          z.object({
            type: z.literal("completed"),
            protocol: z.literal(evolutionProtocol),
          })
            .strict()
            .parse(JSON.parse(data.toString()));
          completed = true;
          stream.end();
          resolve();
          socket.close(1000);
        } catch (error) {
          reject(error);
          stream.destroy(
            error instanceof Error ? error : new Error(String(error)),
          );
          socket.terminate();
        }
      });
      socket.once("error", reject);
      socket.once("close", (code) => {
        signal.removeEventListener("abort", abort);
        stream.end();
        if (!completed)
          reject(
            new Error("云端执行连接已中断，实验进度已保存", {
              cause: new Error(
                `Cloud execution socket closed with code ${code}`,
              ),
            }),
          );
      });
    });
    void completion.catch(() => undefined);
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", reject);
        socket.once("close", () =>
          reject(new Error("云端执行服务当前忙碌或无法连接，请稍后恢复实验")),
        );
      });
      signal.throwIfAborted();
    } catch (error) {
      socket.terminate();
      signal.removeEventListener("abort", abort);
      throw error;
    }
    let initial = true;
    return {
      output: stream,
      completion,
      write: async (packet) => {
        signal.throwIfAborted();
        const input = JSON.stringify(packet);
        const message = initial
          ? JSON.stringify({
              input,
              ticket: this.signer.ticket(input, this.url, timeoutMs),
              timeoutMs,
            })
          : input;
        initial = false;
        if (Buffer.byteLength(message) > 4 * 1024 * 1024)
          throw new Error("云端执行输入超过限制");
        await new Promise<void>((resolve, reject) =>
          socket.send(message, (error) => (error ? reject(error) : resolve())),
        );
      },
      close: async () => {
        socket.terminate();
        await completion.catch(() => undefined);
        stream.destroy();
      },
    };
  }
}
