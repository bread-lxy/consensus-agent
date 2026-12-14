import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import type { PendingDiscussion, MessageView, ToolView } from "@consensus/web-client";
import { DiscussionPanel } from "../src/DiscussionPanel";
import { LiveDiscussionSummary, ResearchConversation, ToolCard, workProgress } from "../src/ResearchConversation";
import { AccountContext } from "../src/account";
let queries: QueryClient;
const plan = { title: "公开资料研究", objective: "核对原始证据", scope: "公开发布资料", steps: [{ id: "read", title: "核查原文", description: "比较来源" }], deliverables: ["研究结论"], constraints: [] };
const pending: PendingDiscussion = { id: "10000000-0000-4000-8000-000000000011", version: 1, kind: "scope", summary: "初步了解后，有两个可研究的方向。", options: [{ id: "engineering", label: "工程能力", description: "关注运行可靠性", recommended: true, evidenceIds: ["m1"] }, { id: "business", label: "实际应用", description: "关注用户采用情况", recommended: false, evidenceIds: [] }], plan };
beforeEach(() => { localStorage.clear(); queries = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } }); });
afterEach(() => { cleanup(); queries.clear(); });
function mount(children: React.ReactNode, owner = "owner-a") { return render(<AccountContext value={{ id: owner, username: "test", legacy: false }}><QueryClientProvider client={queries}><MemoryRouter>{children}</MemoryRouter></QueryClientProvider></AccountContext>); }

test("第一轮单选并编辑旧完整计划，提交失败保留草稿和请求编号", async () => {
  const user = userEvent.setup(), submit = vi.fn().mockRejectedValue(new Error("暂时无法发送"));
  mount(<DiscussionPanel sessionId="session" pending={pending} submit={submit} openMaterial={vi.fn()} />);
  await user.click(screen.getByRole("radio", { name: /工程能力/ }));
  await user.click(screen.getByRole("radio", { name: /实际应用/ }));
  expect(screen.getByRole("radio", { name: /工程能力/ })).toHaveProperty("checked", false);
  await user.click(screen.getByText("编辑计划 · 版本 1"));
  fireEvent.change(screen.getByLabelText("研究目标"), { target: { value: "核对客户采用的证据" } });
  await user.click(screen.getByRole("button", { name: "确认方向，继续研究" }));
  expect(await screen.findByText("暂时无法发送")).toBeTruthy();
  expect(submit.mock.calls[0][0]).toMatchObject({ id: pending.id, version: 1, action: "confirm", selected: ["business"], plan: { objective: "核对客户采用的证据" } });
  await user.click(screen.getByRole("button", { name: "确认方向，继续研究" }));
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
  expect(submit.mock.calls[1][1]).toBe(submit.mock.calls[0][1]);
  expect(screen.queryByRole("button", { name: "依据现有材料完成研究" })).toBeNull();
});

test("折叠和刷新保留未提交草稿，另一个账户与新版本不继承选择", async () => {
  const user = userEvent.setup(), submit = vi.fn(), props = { sessionId: "session", pending, submit, openMaterial: vi.fn() };
  let view = mount(<DiscussionPanel {...props} />);
  await user.click(screen.getByRole("radio", { name: /工程能力/ }));
  fireEvent.change(screen.getByLabelText("你的补充或修改"), { target: { value: "只使用原始资料" } });
  await user.click(screen.getByRole("button", { name: "折叠讨论" })); view.unmount();
  view = mount(<DiscussionPanel {...props} />);
  await user.click(screen.getByRole("button", { name: "展开讨论" }));
  expect(screen.getByRole("radio", { name: /工程能力/ })).toHaveProperty("checked", true);
  expect(screen.getByLabelText("你的补充或修改")).toHaveProperty("value", "只使用原始资料");
  view.unmount(); view = mount(<DiscussionPanel {...props} />, "owner-b");
  expect(screen.getByLabelText("你的补充或修改")).toHaveProperty("value", "");
  view.unmount(); mount(<DiscussionPanel {...props} pending={{ ...pending, version: 2 }} />);
  expect(screen.getByRole("radio", { name: /工程能力/ })).toHaveProperty("checked", false);
  expect(submit).not.toHaveBeenCalled();
});

test("第二轮多选、继续讨论和依据现有材料结束均发送明确动作", async () => {
  const user = userEvent.setup(), submit = vi.fn().mockResolvedValue(undefined), openMaterial = vi.fn();
  mount(<DiscussionPanel sessionId="session" pending={{ ...pending, kind: "focus", plan: undefined }} submit={submit} openMaterial={openMaterial} />);
  await user.click(screen.getByRole("checkbox", { name: /工程能力/ })); await user.click(screen.getByRole("checkbox", { name: /实际应用/ }));
  await user.click(screen.getByRole("button", { name: "查看依据 m1" })); expect(openMaterial).toHaveBeenCalledWith("m1");
  await user.click(screen.getByRole("button", { name: "继续讨论" }));
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(1)); expect(submit.mock.calls[0][0]).toMatchObject({ action: "revise", selected: ["engineering", "business"] });
  await user.click(screen.getByRole("button", { name: "依据现有材料完成研究" }));
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(2)); expect(submit.mock.calls[1][0].action).toBe("finish");
  expect(submit.mock.calls[1][1]).not.toBe(submit.mock.calls[0][1]);
});

test("自定义方向可以单独确认，未完成计划必须修正或取消采用", async () => {
  const user = userEvent.setup(), submit = vi.fn().mockResolvedValue(undefined);
  mount(<DiscussionPanel sessionId="session" pending={pending} submit={submit} openMaterial={vi.fn()} />);
  fireEvent.change(screen.getByLabelText("你的补充或修改"), { target: { value: "研究安全验证" } });
  await user.click(screen.getByText("编辑计划 · 版本 1")); fireEvent.change(screen.getByLabelText("研究目标"), { target: { value: "" } });
  await user.click(screen.getByRole("button", { name: "确认方向，继续研究" }));
  expect(await screen.findByText("请完整填写研究计划，或取消采用该计划。")).toBeTruthy(); expect(submit).not.toHaveBeenCalled();
  await user.click(screen.getByRole("checkbox", { name: "采用以下研究计划（可以编辑）" }));
  await user.click(screen.getByRole("button", { name: "确认方向，继续研究" }));
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(1)); expect(submit.mock.calls[0][0]).toMatchObject({ selected: [], comment: "研究安全验证" }); expect(submit.mock.calls[0][0].plan).toBeUndefined();
});

test("连续工具和折叠分析汇总为一条工作记录，正文仍然按顺序显示", () => {
  const messages: MessageView[] = [{ id: "u", role: "user", finished: true, blocks: [{ index: 0, channel: "text", text: "研究公开证据" }] }, ...[1,2,3].map(n => ({ id: `a${n}`, role: "assistant" as const, finished: true, blocks: [{ index: 0, channel: "thinking" as const, text: `分析记录 ${n}` }] })), { id: "answer", role: "assistant", finished: false, blocks: [{ index: 0, channel: "text", text: "已经取得公开材料。" }] }];
  const tools: ToolView[] = [1,2,3].map(n => ({ id: `t${n}`, afterMessageId: `a${n}`, name: "search_web", status: "completed", input: { query: `查询 ${n}` }, summary: { count: 2 } }));
  const view = mount(<ResearchConversation messages={messages} tools={tools} busy={false} waiting={false} sessionId="s" openMaterial={vi.fn()} />);
  expect(view.container.querySelectorAll(".pi-work-activity")).toHaveLength(1);
  expect(view.container.querySelectorAll(".pi-message-assistant")).toHaveLength(1);
  expect(view.container.querySelector(".pi-work-activity .work-details")).toHaveProperty("open", false);
  expect(screen.getByText("已经取得公开材料。")).toBeTruthy();
  const order = [...view.container.querySelectorAll(".operation-list > details")].map(node => node.classList.contains("pi-thinking") ? "thought" : "tool");
  expect(order).toEqual(["thought", "tool", "thought", "tool", "thought", "tool"]);
});

test("工具摘要展示查询和来源，材料按钮打开实际材料，危险地址不生成链接", async () => {
  const openMaterial = vi.fn(), user = userEvent.setup();
  mount(<ToolCard tool={{ id: "t1", name: "search_web", status: "running", input: { query: "agent evaluation" }, summary: { count: 2, materialId: "m1", items: [{ title: "原始资料", url: "https://example.com/paper" }, { title: "无效地址", url: "javascript:alert(1)" }, { title: "已存材料", materialId: "m2", line: 8 }] } }} openMaterial={openMaterial} />);
  expect(screen.getByRole("link", { name: "原始资料" })).toHaveProperty("href", "https://example.com/paper");
  expect(screen.queryByRole("link", { name: "无效地址" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "已存材料" })); expect(openMaterial).toHaveBeenCalledWith("m2", 8);
});

test("工具进度只使用实际成功记录，失败和未知状态不计为成功检索", () => {
  const completed: ToolView = { id: "ok", name: "search_web", status: "completed", input: { query: "原始资料" }, summary: { count: 3 } };
  const failed: ToolView = { id: "bad", name: "search_web", status: "failed", input: { query: "失败查询" }, summary: { count: 100 } };
  expect(workProgress([completed])).toBe("已检索「原始资料」，取得 3 条结果。");
  expect(workProgress([completed, failed])).toBe("已完成 1 次公开检索；本次检索未完成，请查看失败详情。");
  expect(workProgress([completed, failed, { id: "read", name: "read_source", status: "running", input: { url: "https://example.com/source" } }])).toBe("已完成 1 次公开检索；正在读取「https://example.com/source」。");
  expect(workProgress([{ ...failed, status: "unknown" }])).toBe("本次检索的执行状态待确认。");
  expect(workProgress([{ ...completed, summary: undefined }])).toBe("已完成对「原始资料」的检索。");
  const view = mount(<ResearchConversation messages={[]} tools={[failed]} busy={false} waiting={false} sessionId="s" openMaterial={vi.fn()} />);
  expect(view.container.querySelector(".work-progress")?.textContent).toContain("本次检索未完成");
  expect(view.container.querySelector(".work-query-list")?.textContent).not.toContain("100 条结果");
  expect(view.container.querySelector(".pi-message-assistant")).toBeNull();
});

test("讨论摘要以纯文字显示，不解析模型文字里的 HTML 或 Markdown", () => {
  const view = mount(<LiveDiscussionSummary tool={{ id: "d", name: "present_discussion", status: "running", preview: { title: "讨论", content: "已了解主题。<strong>文字</strong>\n[来源](https://example.com)" } }} />);
  expect(screen.getByRole("region", { name: "正在生成的讨论摘要" })).toBeTruthy();
  expect(view.container.querySelector(".pi-live-discussion p")?.textContent).toContain("<strong>文字</strong>");
  expect(view.container.querySelector(".pi-live-discussion a")).toBeNull();
  expect(view.container.querySelector(".pi-live-discussion strong")).toBeNull();
});
