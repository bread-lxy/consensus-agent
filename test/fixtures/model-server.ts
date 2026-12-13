import type { NetworkDependencies } from "../../src/models/runtime.js";
import type { ResolvedConnection, ConnectionDraft } from "../../src/models/types.js";

export const ownerA = "10000000-0000-4000-8000-000000000001";
export const ownerB = "10000000-0000-4000-8000-000000000002";
export const connectionId = "20000000-0000-4000-8000-000000000001";
export const draft: ConnectionDraft = {
  source: "custom", name: "Mock model", api: "openai-completions",
  baseUrl: "https://model.example/v1", modelId: "mock", apiKey: "test-key-a",
  profile: { contextWindow: 128_000, maxTokens: 4096 },
};
export function selection(api: "openai-completions" | "anthropic-messages" | "openai-responses" = "openai-completions"): ResolvedConnection {
  return {
    apiKey: "test-key-a", source: "personal",
    connection: {
      id: connectionId, ownerId: ownerA, source: "custom", name: "Mock model",
      providerId: "custom-" + connectionId, modelId: "mock", api,
      baseUrl: "https://model.example/v1", fullUrl: false, enabled: true,
      profile: {
        contextWindow: 128_000, maxTokens: 4096, reasoning: false, input: ["text"],
        source: "manual", pricing: null,
      },
    },
  };
}

type Wire = Record<string, any>;
function events(items: Wire[], named = false) {
  return new Response(items.map(item => (named ? "event: " + item.type + "\n" : "") + "data: " + JSON.stringify(item) + "\n\n").join("") +
    (named ? "" : "data: [DONE]\n\n"), { headers: { "content-type": "text/event-stream" } });
}
function toolOutput(body: Wire): string | undefined {
  for (const message of (body.messages ?? body.input ?? []).toReversed()) {
    if (message.role === "tool") return typeof message.content === "string" ? message.content : message.content?.[0]?.text;
    if (message.type === "function_call_output") return typeof message.output === "string" ? message.output : message.output?.[0]?.text;
    if (Array.isArray(message.content)) {
      const result = message.content.find((c: Wire) => c.type === "tool_result");
      if (result) return typeof result.content === "string" ? result.content : result.content?.[0]?.text;
    }
  }
  return undefined;
}
function completions(body: Wire, tool: boolean, answer: string, toolName = "connection_probe", args: Wire = {}, batch?: { name: string; args: Wire }[]) {
  const common = { id: "chatcmpl-test", object: "chat.completion.chunk", created: 1, model: body.model };
  return events([
    { ...common, choices: [{ index: 0, delta: tool
      ? { role: "assistant", tool_calls: (batch ?? [{ name: toolName, args }]).map((call, index) => ({ index, id: "probe-call-" + (body.messages?.length ?? 0) + "-" + index, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } })) }
      : { role: "assistant", content: answer }, finish_reason: null }] },
    { ...common, choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } },
  ]);
}
function anthropic(body: Wire, tool: boolean, answer: string) {
  return events([
    { type: "message_start", message: { id: "msg_test", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage: { input_tokens: 100, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: tool ? { type: "tool_use", id: "probe-call", name: "connection_probe", input: {} } : { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: tool ? { type: "input_json_delta", partial_json: "{}" } : { type: "text_delta", text: answer } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 10 } },
    { type: "message_stop" },
  ], true);
}
function responses(body: Wire, tool: boolean, answer: string) {
  const item = tool
    ? { id: "fc_test", type: "function_call", call_id: "probe-call", name: "connection_probe", arguments: "{}", status: "completed" }
    : { id: "msg_test", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: answer, annotations: [] }] };
  const response = { id: "resp_test", object: "response", model: body.model, created_at: 1, output: [item], status: "completed", usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 } };
  return events([
    { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: tool ? { ...item, arguments: "" } : { ...item, content: [] } },
    tool ? { type: "response.function_call_arguments.delta", output_index: 0, item_id: item.id, delta: "{}" }
      : { type: "response.output_text.delta", output_index: 0, item_id: item.id, content_index: 0, delta: answer },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response },
  ], true);
}

export function modelServer() {
  const requests: { url: string; headers: Headers; body: Wire }[] = [];
  const state = { failures: 0, status: 503, noTools: false, discoveryStatus: 200, price: "0", streamError: false, invalidTool: false, title: "Agent 最新发展与公开证据", titleError: false, titleFenced: false, answer: "" };
  const toolCalls: { name: string; args: Wire }[] = [];
  const toolBatches: { name: string; args: Wire }[][] = [];
  const network: NetworkDependencies = {
    resolve: async () => [{ address: "93.184.216.34", family: 4 }],
    send: async request => {
      const body = request.method === "GET" ? {} : JSON.parse(await request.text()) as Wire;
      requests.push({ url: request.url, headers: request.headers, body });
      const titleRequest = JSON.stringify(body.system ?? body.instructions ?? (body.messages ?? body.input)?.filter((message: Wire) => ["system", "developer"].includes(message.role)) ?? "").includes("Generate a concise, neutral research topic title");
      if (titleRequest) {
        const json = JSON.stringify({ title: state.title });
        const answer = state.titleError ? "invalid title JSON" : state.titleFenced ? "```json\n" + json + "\n```" : json;
        if (new URL(request.url).pathname.endsWith("/messages")) return anthropic(body, false, answer);
        if (new URL(request.url).pathname.endsWith("/responses")) return responses(body, false, answer);
        return completions(body, false, answer);
      }
      if (request.method === "GET") return Response.json({ data: [{
        id: "mock:free", name: "Mock free", context_length: 128_000,
        top_provider: { max_completion_tokens: 4096 },
        pricing: { prompt: state.price, completion: state.price, request: state.price },
        supported_parameters: ["tools"],
      }] }, { status: state.discoveryStatus });
      if (state.failures > 0) {
        state.failures--;
        return Response.json({ error: { message: "upstream echoed test-key-a", type: "server_error" } }, { status: state.status });
      }
      if (state.streamError) return events([{ type: "error", code: "invalid_api_key", message: "upstream echoed test-key-a" }], true);
      if (state.invalidTool) return completions(body, true, "", "unknown_tool");
      const batch = toolBatches.shift();
      if (batch) return completions(body, true, "", "", {}, batch);
      const nextCall = toolCalls.shift();
      if (nextCall) return completions(body, true, "", nextCall.name, nextCall.args);
      const token = toolOutput(body);
      const tool = Boolean(body.tools?.some((entry: Wire) => (entry.name ?? entry.function?.name) === "connection_probe")) && !token && !state.noTools;
      const answer = state.answer || token || "mock-answer";
      if (new URL(request.url).pathname.endsWith("/messages")) return anthropic(body, tool, answer);
      if (new URL(request.url).pathname.endsWith("/responses")) return responses(body, tool, answer);
      return completions(body, tool, answer);
    },
  };
  return { network, requests, state, toolCalls, toolBatches };
}
