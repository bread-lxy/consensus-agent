import test from "node:test";
import assert from "node:assert/strict";
import { createSession } from "../../src/agent.js";
import type { ResearchToolDetails } from "../../src/tools/index.js";
import { modelServer, selection } from "../fixtures/model-server.js";

test("真实 Pi：并行工具的阶段先于结束事件，进度不进入模型和会话记录，缓存不重复报告阶段", async () => {
  const server = modelServer();
  const url = "https://source.example/a.txt";
  server.toolBatches.push([
    { name: "read_source", args: { url } },
    { name: "read_source", args: { url: "https://source.example/b.txt" } },
  ]);
  server.toolCalls.push({ name: "read_source", args: { url } });
  const session = await createSession(selection(), { network: server.network, researchDependencies: { network: {
    resolve: async () => [{ address: "93.184.216.34", family: 4 }],
    send: async request => new Response(`Evidence at ${request.url}`, { headers: { "content-type": "text/plain" } }),
  } } });
  const events: { type: string; id?: string; phase?: string }[] = [];
  const unsubscribe = session.subscribe(event => {
    if (event.type === "tool_execution_update") {
      const details = event.partialResult.details as ResearchToolDetails;
      events.push({ type: event.type, id: event.toolCallId, phase: details.progress?.phase });
    } else if (event.type === "tool_execution_start" || event.type === "tool_execution_end") {
      events.push({ type: event.type, id: event.toolCallId });
    } else if (event.type === "agent_settled") events.push({ type: event.type });
  });
  try {
    await session.prompt("Read both original sources, then reuse the first source.");
    const starts = events.filter(event => event.type === "tool_execution_start");
    assert.equal(starts.length, 3);
    assert.equal(new Set(starts.map(event => event.id)).size, 3);
    assert.ok(events.indexOf(starts[1]!) < events.findIndex(event => event.type === "tool_execution_end"));
    for (const start of starts.slice(0, 2)) {
      const callEvents = events.filter(event => event.id === start.id);
      assert.deepEqual(callEvents.map(event => event.type), ["tool_execution_start", "tool_execution_update", "tool_execution_update", "tool_execution_end"]);
      assert.deepEqual(callEvents.filter(event => event.phase).map(event => event.phase), ["downloading", "parsing"]);
    }
    assert.deepEqual(events.filter(event => event.id === starts[2]!.id).map(event => event.type), ["tool_execution_start", "tool_execution_end"]);
    assert.equal(events.at(-1)?.type, "agent_settled");
    for (const messages of [session.messages, session.sessionManager.getEntries(), server.requests.map(request => request.body.messages)]) {
      assert.doesNotMatch(JSON.stringify(messages), /正在下载原文|正在提取原文正文|"progress"/);
    }
  } finally { unsubscribe(); session.dispose(); }
});

test("真实 Pi：取消下载后无后续进度或材料，结束事件先于会话空闲", async () => {
  const server = modelServer();
  server.toolCalls.push({ name: "read_source", args: { url: "https://source.example/slow.txt" } });
  let start!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  let requestSignal: AbortSignal | undefined, streamCancelled = false;
  const session = await createSession(selection(), { network: server.network, researchDependencies: { network: {
    resolve: async () => [{ address: "93.184.216.34", family: 4 }],
    send: async request => {
      requestSignal = request.signal;
      const response = new Response(new ReadableStream({ cancel() { streamCancelled = true; } }), { headers: { "content-type": "text/plain" } });
      start(); return response;
    },
  } } });
  const updates: string[] = [], ends: boolean[] = [];
  let settled = 0;
  const unsubscribe = session.subscribe(event => {
    if (event.type === "tool_execution_update") updates.push(event.partialResult.details.progress.phase);
    if (event.type === "tool_execution_end") ends.push(event.isError);
    if (event.type === "agent_settled") settled++;
  });
  try {
    const prompt = session.prompt("Read the source.");
    await started;
    await session.abort(); await prompt;
    assert.equal(requestSignal?.aborted, true); assert.equal(streamCancelled, true);
    assert.deepEqual(updates, ["downloading"]); assert.deepEqual(ends, [true]); assert.equal(settled, 1);
    assert.equal(session.isIdle, true);
    server.toolCalls.push({ name: "search_materials", args: { query: "" } });
    await session.prompt("List saved materials.");
    const result = session.messages.findLast(message => message.role === "toolResult");
    assert.equal(result?.role, "toolResult");
    const text = result?.content.find(content => content.type === "text");
    assert.equal(JSON.parse(text?.type === "text" ? text.text : "").matches.length, 0);
    assert.deepEqual(updates, ["downloading"]);
  } finally { unsubscribe(); session.dispose(); }
});
