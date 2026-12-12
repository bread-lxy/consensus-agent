import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import type { EventBody, StartResearchInput, WebEvent } from "@consensus/web-client";
import { NewResearch } from "../src/App";
import { Research } from "../src/research";

const { client } = vi.hoisted(() => ({ client: { connections: vi.fn(), startResearch: vi.fn(), sessionMetadata: vi.fn(), events: vi.fn(),
  chat: vi.fn(), materials: vi.fn(), updateSession: vi.fn(), cancel: vi.fn() } }));
vi.mock("../src/api", () => ({ client, api: {} }));
const id = "10000000-0000-4000-8000-000000000001";
let queries: QueryClient;
let metadata: { sessionId: string; title: string; titleStatus: string; archived: boolean };

async function* stream(question?: string): AsyncGenerator<WebEvent> {
  const bodies: EventBody[] = [{ type: "snapshot", data: { phase: "begin", run: null } }];
  if (question) bodies.push(
    { type: "message.start", data: { messageId: "user", role: "user" } },
    { type: "message.delta", data: { messageId: "user", contentIndex: 0, channel: "text", delta: question } },
    { type: "message.end", data: { messageId: "user" } },
    { type: "tool.start", data: { id: "search", name: "search_web", status: "running" } },
    { type: "tool.end", data: { id: "search", name: "search_web", status: "completed", result: "已找到公开来源" } },
    { type: "message.start", data: { messageId: "answer", role: "assistant" } },
    { type: "message.delta", data: { messageId: "answer", contentIndex: 0, channel: "text", delta: "已经开始研究并取得公开证据。" } },
    { type: "message.end", data: { messageId: "answer" } },
  );
  bodies.push({ type: "snapshot", data: { phase: "end" } }, { type: "done", data: { status: "completed", run: null } });
  for (const [sequence, body] of bodies.entries()) yield { version: 1, sessionId: id, requestId: id, runId: null, streamId: id, sequence, snapshot: true, body };
}
function mount(path = "/new") {
  return render(<QueryClientProvider client={queries}><MemoryRouter initialEntries={[path]}><Routes>
    <Route path="/new" element={<NewResearch />} /><Route path="/research/:sessionId" element={<Research />} />
  </Routes></MemoryRouter></QueryClientProvider>);
}
beforeEach(() => {
  vi.resetAllMocks();
  queries = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  metadata = { sessionId: id, title: "自动生成的研究标题", titleStatus: "ready", archived: false };
  client.connections.mockResolvedValue([]); client.materials.mockResolvedValue({ matches: [], total: 0, next_offset: null });
  client.sessionMetadata.mockImplementation(async () => ({ ...metadata }));
  client.startResearch.mockImplementation(async (input: StartResearchInput) => {
    client.events.mockImplementation(() => stream(input.question)); return { sessionId: id, requestId: input.requestId };
  });
  client.events.mockImplementation(() => stream());
  client.chat.mockImplementation(input => stream(input.message));
});
afterEach(() => { cleanup(); queries.clear(); });

test("填写问题后直接开始，名称可以留空；会话显示首条消息、回答和工具结果", async () => {
  const user = userEvent.setup(); mount();
  await user.type(screen.getByLabelText("研究问题"), "研究 agent 的最新动态");
  await user.click(screen.getByRole("button", { name: "开始研究" }));
  expect(await screen.findByText("已经开始研究并取得公开证据。")).toBeTruthy();
  expect(screen.getByText("研究 agent 的最新动态")).toBeTruthy();
  expect(screen.getByText("搜索公开资料")).toBeTruthy();
  expect(screen.getByRole("heading", { name: "自动生成的研究标题" })).toBeTruthy();
  expect(client.startResearch).toHaveBeenCalledTimes(1);
  expect(client.startResearch.mock.calls[0][0]).toMatchObject({ question: "研究 agent 的最新动态", title: undefined, selection: { mode: "auto" } });
});

test("创建接口失败显示原因，再次提交保留请求编号；手动名称、范围与截止时间传入接口", async () => {
  const user = userEvent.setup(); mount();
  await user.type(screen.getByLabelText("研究问题"), "核查公开信息");
  await user.type(screen.getByLabelText("研究名称（可选）"), "我的研究名称");
  await user.type(screen.getByLabelText("研究范围"), "近期公开资料");
  fireEvent.change(screen.getByLabelText("信息截止时间（可选）"), { target: { value: "2026-12-12T08:30" } });
  await user.selectOptions(screen.getByLabelText("报告语言"), "en");
  client.startResearch.mockRejectedValueOnce(new Error("模型连接不可用，请检查设置"));
  await user.click(screen.getByRole("button", { name: "开始研究" }));
  expect(await screen.findByText("模型连接不可用，请检查设置")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "开始研究" }));
  await screen.findByText("已经开始研究并取得公开证据。");
  expect(client.startResearch.mock.calls[0][0]).toEqual(client.startResearch.mock.calls[1][0]);
  expect(client.startResearch.mock.calls[0][0]).toMatchObject({ title: "我的研究名称", context: { scope: "近期公开资料", informationCutoff: new Date("2026-12-12T08:30").toISOString(), outputPreference: "本次研究的回答和报告使用English。" } });
});

test("标题完成后页面自动刷新名称，已经创建的空会话可以直接开始", async () => {
  const user = userEvent.setup(); metadata.title = "研究一下 agent 的最新动态和发展"; metadata.titleStatus = "pending";
  mount(`/research/${id}`);
  expect(await screen.findByText("正在生成研究标题…")).toBeTruthy();
  metadata.titleStatus = "ready"; metadata.title = "Agent 近期进展";
  await waitFor(() => expect(screen.getByRole("heading", { name: "Agent 近期进展" })).toBeTruthy(), { timeout: 3500 });
  await user.click(screen.getByRole("button", { name: "以当前名称作为问题开始研究" }));
  await screen.findByText("已经开始研究并取得公开证据。");
  expect(client.chat.mock.calls[0][0]).toMatchObject({ sessionId: id, message: "Agent 近期进展" });
});
