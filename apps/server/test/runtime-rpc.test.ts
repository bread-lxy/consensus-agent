import { afterEach, describe, expect, it } from "vitest";
import { type RpcEvent, StdioRpcClient } from "../src/runtime/rpc.js";

const clients: StdioRpcClient[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.stop()));
});

// This process is a JSON-RPC transport fixture. It has no model, inference, or research-output logic.
const fixture = String.raw`
const readline = require("node:readline");
const send = (value) => process.stdout.write(JSON.stringify(value) + "\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (!message.method) return;
  if (message.method === "echo") {
    process.stdout.write(JSON.stringify({id:message.id,result:message.params}).slice(0,12));
    setTimeout(()=>process.stdout.write(JSON.stringify({id:message.id,result:message.params}).slice(12)+"\n"),5);
  } else if (message.method === "notify") {
    send({method:"item/completed",params:{threadId:"transport-thread"}});
    send({id:message.id,result:{}});
  } else if (message.method === "error") {
    send({id:message.id,error:{code:401,message:"authentication required",data:{retryable:false}}});
  } else if (message.method === "invalid") {
    process.stdout.write("invalid-json\n");
  } else if (message.method === "exit") {
    process.exit(2);
  }
});
`;
async function client(onNotification?: (event: RpcEvent) => void) {
  const value = new StdioRpcClient({
    executable: process.execPath,
    args: ["-e", fixture],
    cwd: process.cwd(),
    requestTimeoutMs: 1000,
    onNotification,
  });
  clients.push(value);
  await value.start();
  return value;
}

describe("official app-server JSON-RPC transport", () => {
  it("decodes fragmented lines and preserves request identifiers", async () => {
    const rpc = await client();
    await expect(rpc.request("echo", { value: "资料" })).resolves.toEqual({
      value: "资料",
    });
  });
  it("delivers notifications separately from RPC responses", async () => {
    const events: RpcEvent[] = [];
    const rpc = await client((event) => events.push(event));
    await rpc.request("notify");
    expect(events).toEqual([
      { method: "item/completed", params: { threadId: "transport-thread" } },
    ]);
  });
  it("preserves provider error codes and rejects request timeouts", async () => {
    const rpc = await client();
    await expect(rpc.request("error")).rejects.toMatchObject({
      code: 401,
      details: { retryable: false },
    });
    await expect(rpc.request("unanswered", {}, 20)).rejects.toMatchObject({
      code: "RPC_TIMEOUT",
    });
    await expect(rpc.request("echo", { alive: true })).resolves.toEqual({
      alive: true,
    });
  });
  it("rejects all outstanding requests when the process exits", async () => {
    const rpc = await client();
    const waiting = expect(rpc.request("unanswered")).rejects.toMatchObject({
      code: "PROCESS_EXIT",
    });
    const exiting = expect(rpc.request("exit")).rejects.toMatchObject({
      code: "PROCESS_EXIT",
    });
    await Promise.all([waiting, exiting]);
  });
  it("rejects malformed protocol output instead of silently losing the request", async () => {
    const rpc = await client();
    await expect(rpc.request("invalid")).rejects.toMatchObject({
      code: "PROTOCOL_ERROR",
    });
  });
});

