import { createHash, createPublicKey, verify } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import {
  CloudEvolutionRunner,
  EvolutionSigner,
  evolutionProtocol,
  hyperagentsCommit,
} from "../src/evolution/cloud.js";
import { executeWorker } from "../src/evolution/execution.js";

const secret = "software-fixture-signing-secret-not-a-production-credential";
const healthy = {
  status: "ready",
  protocol: evolutionProtocol,
  upstreamCommit: hyperagentsCommit,
  isolated: true,
  busy: false,
};
const input = { mode: "task", limits: { modelRequests: 1, toolCalls: 1 } };
const result = {
  jsonrpc: "2.0",
  method: "worker.result",
  params: {
    status: "ok",
    prediction: "fixture",
    upstreamCommit: hyperagentsCommit,
  },
};
let server: Server | undefined;
let sockets: WebSocketServer | undefined;

function output(socket: WebSocket, packet: unknown) {
  socket.send(Buffer.from(JSON.stringify(packet) + "\n"));
}

function complete(socket: WebSocket) {
  socket.send(
    JSON.stringify({ type: "completed", protocol: evolutionProtocol }),
  );
}

async function fixture(
  onConnection: (socket: WebSocket) => void,
  health: unknown = healthy,
) {
  server = createServer((_request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(health));
  });
  sockets = new WebSocketServer({ server });
  sockets.on("connection", onConnection);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const signer = new EvolutionSigner(secret);
  return { cloud: new CloudEvolutionRunner(url, signer), signer, url };
}
afterEach(async () => {
  for (const client of sockets?.clients ?? []) client.terminate();
  await new Promise<void>((resolve) =>
    sockets ? sockets.close(() => resolve()) : resolve(),
  );
  await new Promise<void>((resolve) =>
    server ? server.close(() => resolve()) : resolve(),
  );
  server = undefined;
  sockets = undefined;
});

describe("authenticated cloud evolution transport", () => {
  it("binds a verifiable ticket to the exact input, destination and execution limit", () => {
    const signer = new EvolutionSigner(secret);
    const publicKey = createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: signer.publicKey.key },
      format: "jwk",
    });
    const ticket = signer.ticket(
      JSON.stringify(input),
      "https://runner.example.org",
      42000,
    );
    const [payload, signature] = ticket.split(".");
    expect(
      verify(
        null,
        Buffer.from(payload!),
        publicKey,
        Buffer.from(signature!, "base64url"),
      ),
    ).toBe(true);
    expect(
      JSON.parse(Buffer.from(payload!, "base64url").toString()),
    ).toMatchObject({
      protocol: evolutionProtocol,
      aud: "https://runner.example.org",
      timeoutMs: 42000,
      sha256: createHash("sha256").update(JSON.stringify(input)).digest("hex"),
    });
    expect(
      verify(
        null,
        Buffer.from(payload! + "x"),
        publicKey,
        Buffer.from(signature!, "base64url"),
      ),
    ).toBe(false);
    expect(new EvolutionSigner(secret).publicKey).toEqual(signer.publicKey);
    expect(new EvolutionSigner(secret + "other").publicKey).not.toEqual(
      signer.publicKey,
    );
    expect(JSON.stringify(signer.publicKey)).not.toContain(secret);
  });

  it("requires the verified pinned isolation health response", async () => {
    const { cloud } = await fixture(() => {}, { ...healthy, isolated: false });
    expect(await cloud.status()).toMatchObject({ available: false });
  });

  it("runs the existing model RPC protocol over a signed socket", async () => {
    const received: unknown[] = [];
    const { cloud, url } = await fixture((socket) =>
      socket.on("message", (data) => {
        const packet = JSON.parse(data.toString());
        received.push(packet);
        if (packet.ticket)
          output(socket, {
            jsonrpc: "2.0",
            id: 1,
            method: "model.complete",
            params: { messages: [] },
          });
        else {
          output(socket, result);
          complete(socket);
          socket.close(1000);
        }
      }),
    );
    expect(await cloud.status()).toMatchObject({
      available: true,
      executionState: "ready",
    });
    const handler = vi.fn().mockResolvedValue({ text: "software fixture" });
    expect(
      await executeWorker(
        { image: "unused", cloud },
        input,
        handler,
        undefined,
        5000,
      ),
    ).toMatchObject({ prediction: "fixture" });
    expect(handler).toHaveBeenCalledWith(
      "model.complete",
      { messages: [] },
      "1",
      expect.any(AbortSignal),
    );
    const initial = received[0] as {
      input: string;
      ticket: string;
      timeoutMs: number;
    };
    expect(initial.input).toBe(JSON.stringify(input));
    expect(
      JSON.parse(
        Buffer.from(initial.ticket.split(".")[0]!, "base64url").toString(),
      ).aud,
    ).toBe(url);
    expect(received[1]).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { text: "software fixture" },
    });
  });

  it("rejects unapproved host operations before invoking any handler", async () => {
    const { cloud } = await fixture((socket) =>
      socket.once("message", () =>
        output(socket, {
          jsonrpc: "2.0",
          id: 1,
          method: "credentials.read",
        }),
      ),
    );
    const handler = vi.fn();
    await expect(
      executeWorker(
        { image: "unused", cloud },
        input,
        handler,
        undefined,
        5000,
      ),
    ).rejects.toThrow("未授权操作");
    expect(handler).not.toHaveBeenCalled();
  });

  it("cancels a stalled candidate without waiting for its execution deadline", async () => {
    const controller = new AbortController();
    const { cloud } = await fixture((socket) =>
      socket.once("message", () =>
        controller.abort(new Error("fixture cancelled")),
      ),
    );
    await expect(
      executeWorker(
        { image: "unused", cloud },
        input,
        vi.fn(),
        controller.signal,
        60000,
      ),
    ).rejects.toThrow("fixture cancelled");
  });

  it("rejects an interrupted socket even if it emitted a success packet", async () => {
    const { cloud } = await fixture((socket) =>
      socket.once("message", () => {
        output(socket, result);
        socket.close(1011);
      }),
    );
    await expect(
      executeWorker(
        { image: "unused", cloud },
        input,
        vi.fn(),
        undefined,
        5000,
      ),
    ).rejects.toThrow("连接已中断");
  });

  it("preserves a structured candidate failure for subsequent diagnosis", async () => {
    const { cloud } = await fixture((socket) =>
      socket.once("message", () => {
        output(socket, {
          jsonrpc: "2.0",
          method: "worker.result",
          params: {
            status: "error",
            error: {
              code: "WorkerError",
              message: "Candidate must retain both programs",
            },
          },
        });
        socket.close(1011);
      }),
    );
    await expect(
      executeWorker(
        { image: "unused", cloud },
        input,
        vi.fn(),
        undefined,
        5000,
      ),
    ).rejects.toThrow("Candidate must retain both programs");
  });

  it("requires runner completion even after a normal socket close", async () => {
    const { cloud } = await fixture((socket) =>
      socket.once("message", () => {
        output(socket, result);
        socket.close(1000);
      }),
    );
    await expect(
      executeWorker(
        { image: "unused", cloud },
        input,
        vi.fn(),
        undefined,
        5000,
      ),
    ).rejects.toThrow("连接已中断");
  });

  it("finishes after trusted completion without waiting for a proxy to close", async () => {
    const { cloud } = await fixture((socket) =>
      socket.once("message", () => {
        output(socket, result);
        complete(socket);
        socket.terminate();
      }),
    );
    expect(
      await executeWorker(
        { image: "unused", cloud },
        input,
        vi.fn(),
        undefined,
        5000,
      ),
    ).toMatchObject({ prediction: "fixture" });
  });

  it("does not treat candidate output as a trusted completion frame", async () => {
    const { cloud } = await fixture((socket) =>
      socket.once("message", () => {
        output(socket, { type: "completed", protocol: evolutionProtocol });
        socket.close(1000);
      }),
    );
    await expect(
      executeWorker(
        { image: "unused", cloud },
        input,
        vi.fn(),
        undefined,
        5000,
      ),
    ).rejects.toThrow("协议无效");
  });
});
