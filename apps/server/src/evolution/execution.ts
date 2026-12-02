import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { promisify } from "node:util";
import { AgentArtifact } from "@consensus/contracts";
import { z } from "zod";
import type { CloudEvolutionRunner } from "./cloud.js";

const exec = promisify(execFile);
const usageSchema = z.object({
  modelRequests: z.number().int().nonnegative(),
  tokens: z.number().int().nonnegative(),
  toolCalls: z.number().int().nonnegative(),
});
const successSchema = z
  .object({
    status: z.literal("ok"),
    prediction: z.unknown().optional(),
    artifacts: z.array(AgentArtifact).optional(),
    rationale: z.string().optional(),
    upstreamCommit: z.string(),
    usage: usageSchema.optional(),
  })
  .passthrough();
const resultSchema = z.discriminatedUnion("status", [
  successSchema,
  z
    .object({
      status: z.literal("error"),
      error: z
        .union([
          z.string(),
          z.object({ code: z.string().optional(), message: z.string() }),
        ])
        .optional(),
      usage: usageSchema.optional(),
    })
    .passthrough(),
]);
export type WorkerResult = z.infer<typeof successSchema>;
export type WorkerHandler = (
  method: string,
  params: unknown,
  id: string,
  signal: AbortSignal,
) => Promise<unknown>;
export interface ExecutionSession {
  output: Readable;
  diagnostics?: Readable;
  completion: Promise<void>;
  write(packet: unknown): Promise<void>;
  close(): Promise<void>;
}

function dockerSession(image: string): ExecutionSession {
  const name = "consensus-rsi-" + randomUUID();
  const child = spawn(
    "docker",
    [
      "run",
      "--rm",
      "-i",
      "--name",
      name,
      "--network",
      "none",
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--pids-limit",
      "128",
      "--memory",
      "1g",
      "--cpus",
      "2",
      "--user",
      "65532:65532",
      "--tmpfs",
      "/candidate:rw,nosuid,nodev,size=16m,uid=65532,gid=65532",
      "--tmpfs",
      "/output:rw,nosuid,nodev,size=32m,uid=65532,gid=65532",
      "--tmpfs",
      "/tmp:rw,nosuid,nodev,size=64m,uid=65532,gid=65532",
      image,
    ],
    { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
  );
  let closed = false,
    errors = "";
  child.stderr.on("data", (chunk) => {
    errors = (errors + String(chunk)).slice(-4000);
  });
  const completion = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.stdin.on("error", reject);
    child.once("close", (code) => {
      closed = true;
      if (code === 0) resolve();
      else reject(new Error("隔离演化运行失败：" + errors));
    });
  });
  void completion.catch(() => undefined);
  let cleanup: Promise<void> | undefined;
  return {
    output: child.stdout,
    diagnostics: child.stderr,
    completion,
    write: async (packet) => {
      if (child.stdin.destroyed || child.stdin.writableEnded)
        throw new Error("隔离运行器连接已关闭");
      await new Promise<void>((resolve, reject) =>
        child.stdin.write(JSON.stringify(packet) + "\n", (error) =>
          error ? reject(error) : resolve(),
        ),
      );
    },
    close: () =>
      (cleanup ??= (async () => {
        const removal = exec("docker", ["rm", "-f", name], {
          windowsHide: true,
          timeout: 15000,
        }).catch(() => undefined);
        if (!closed) child.kill();
        await removal;
      })()),
  };
}

export async function executeWorker(
  options: { image: string; cloud?: CloudEvolutionRunner },
  input: Record<string, unknown>,
  handler: WorkerHandler,
  signal?: AbortSignal,
  timeoutMs = 600000,
): Promise<WorkerResult> {
  signal?.throwIfAborted();
  const limits = z
    .object({
      modelRequests: z.number().int().positive().max(100000),
      toolCalls: z.number().int().positive().max(1000000),
    })
    .parse(input.limits);
  if (input.mode !== "meta" && input.mode !== "task")
    throw new Error("隔离运行模式无效");
  const counters = { modelRequests: 0, toolCalls: 0 };
  const seenRequests = new Set<string>();
  const controller = new AbortController();
  const abort = () =>
    controller.abort(signal?.reason ?? new Error("隔离执行已取消"));
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  const timer = setTimeout(
    () => controller.abort(new Error("隔离执行达到时间上限")),
    timeoutMs,
  );
  timer.unref();
  let session: ExecutionSession | undefined;
  let lines: ReturnType<typeof createInterface> | undefined;
  const terminate = () => {
    void session?.close();
  };
  controller.signal.addEventListener("abort", terminate, { once: true });
  try {
    session = options.cloud
      ? await options.cloud.open(controller.signal, timeoutMs)
      : dockerSession(options.image);
    controller.signal.throwIfAborted();
    let result: z.infer<typeof resultSchema> | undefined;
    void session.completion.catch((error: unknown) => {
      if (!result) controller.abort(error);
    });
    session.output.on("error", (error) => controller.abort(error));
    let bytes = 0;
    session.output.on("data", (chunk) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > 32 * 1024 * 1024)
        controller.abort(new Error("隔离运行器输出超过限制"));
    });
    lines = createInterface({ input: session.output, crlfDelay: Infinity });
    const output = lines[Symbol.asyncIterator]();
    await session.write(input);
    for await (const line of output) {
      controller.signal.throwIfAborted();
      if (Buffer.byteLength(line) > 4 * 1024 * 1024)
        throw new Error("隔离运行器输出超过限制");
      const packet = JSON.parse(line) as {
        jsonrpc?: string;
        id?: string | number;
        method?: string;
        params?: unknown;
      };
      if (packet.jsonrpc !== "2.0") throw new Error("隔离运行器协议无效");
      if (result) throw new Error("隔离运行器在结束结果后继续发送请求");
      if (packet.method === "worker.result") {
        result = resultSchema.parse(packet.params);
        continue;
      }
      if (
        packet.id === undefined ||
        !["model.complete", "research.tool", "tool.admit"].includes(
          packet.method ?? "",
        )
      )
        throw new Error("隔离运行器请求了未授权操作");
      const id = String(packet.id);
      if (seenRequests.has(id)) throw new Error("隔离运行器重复使用请求编号");
      seenRequests.add(id);
      if (packet.method === "model.complete") {
        if (++counters.modelRequests > limits.modelRequests)
          throw new Error("隔离运行器达到宿主模型请求上限");
      } else {
        if (
          (input.mode === "task" && packet.method !== "research.tool") ||
          (input.mode === "meta" && packet.method !== "tool.admit")
        )
          throw new Error("当前 Agent 无权请求此类工具");
        if (++counters.toolCalls > limits.toolCalls)
          throw new Error("隔离运行器达到宿主工具调用上限");
      }
      const response = await handler(
        packet.method!,
        packet.params,
        id,
        controller.signal,
      );
      controller.signal.throwIfAborted();
      await session.write({ jsonrpc: "2.0", id: packet.id, result: response });
    }
    try {
      await session.completion;
    } catch (error) {
      // A valid failure packet is useful diagnostic evidence. An interrupted
      // success packet must still fail, because execution did not finish cleanly.
      if (result?.status !== "error") throw error;
    }
    controller.signal.throwIfAborted();
    if (!result) throw new Error("隔离运行器没有返回结果");
    if (result.status === "error")
      throw new Error(
        (typeof result.error === "string"
          ? result.error
          : result.error?.message) ?? "隔离运行器执行失败",
      );
    return result;
  } catch (error) {
    controller.signal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    controller.signal.removeEventListener("abort", terminate);
    controller.abort(new Error("隔离执行已结束"));
    await session?.close();
    lines?.close();
  }
}
