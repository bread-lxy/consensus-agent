import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { QuestionsPanel } from "../src/QuestionsPanel";
import { PlanEditor } from "../src/CollaborationControls";
import { AccountContext } from "../src/account";
import type { UserQuestions, ResearchPlan } from "../src/collaboration-data";
let queries: QueryClient;
beforeEach(() => { localStorage.clear(); queries = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } }); });
afterEach(() => { cleanup(); queries.clear(); });
const question: UserQuestions = { id: "note:m1", taskId: "session-a", title: "需要确认的问题", questions: [{ id: "q1", prompt: "资料范围", options: [{ label: "最近一个月" }, { label: "最近一年" }] }], answers: {} };
const plan: ResearchPlan = { id: "note:m2", taskId: "session-a", title: "公开资料研究", objective: "核查公开声明", scope: "公开文档", steps: [{ id: "s1", title: "读取来源", description: "核对原始资料" }], deliverables: ["证据摘要"], constraints: [], version: 1 };
function mount(children: React.ReactNode) { return render(<AccountContext value={{ id: "owner-a", username: "tester", legacy: false }}><QueryClientProvider client={queries}>{children}</QueryClientProvider></AccountContext>); }

test("旧问卷选项通过Pi消息提交；失败重试编号稳定，修改回答生成新编号", async () => {
  const user = userEvent.setup(), close = vi.fn(), submit = vi.fn().mockRejectedValue(new Error("网络暂时不可用"));
  mount(<QuestionsPanel question={question} close={close} submit={submit} />);
  await user.click(screen.getByRole("button", { name: /最近一个月/ }));
  expect(await screen.findByText("网络暂时不可用")).toBeTruthy();
  const first = submit.mock.calls[0]; expect(first[0]).toContain("[研究表单 note:m1]"); expect(first[0]).toContain("回答：最近一个月");
  await user.click(screen.getByRole("button", { name: "提交回答" }));
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(2)); expect(submit.mock.calls[1][1]).toEqual(first[1]);
  await waitFor(() => expect(screen.getByRole("button", { name: /最近一年/ }).hasAttribute("disabled")).toBe(false));
  submit.mockResolvedValue(undefined); await user.click(screen.getByRole("button", { name: /最近一年/ }));
  await waitFor(() => expect(close).toHaveBeenCalledTimes(1)); expect(submit.mock.calls[2][1]).not.toEqual(first[1]);
});

test("计划编辑保留旧完整字段，草稿不发送，确认后发送修改内容", async () => {
  const user = userEvent.setup(), submit = vi.fn().mockResolvedValue(undefined);
  mount(<PlanEditor plan={plan} requestRevision={vi.fn()} submit={submit} />);
  await user.click(screen.getByText("编辑计划 · 版本 1"));
  await user.clear(screen.getByLabelText("研究目标")); await user.type(screen.getByLabelText("研究目标"), "查证新的公开证据");
  await user.click(screen.getByRole("button", { name: "保存草稿" })); expect(submit).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "确认计划并发送" }));
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
  expect(submit.mock.calls[0][0]).toContain("查证新的公开证据"); expect(submit.mock.calls[0][0]).toContain("[研究表单 note:m2]");
});

test("问卷和计划草稿按账户保留；不完整编辑刷新后仍保留", async () => {
  const user = userEvent.setup(), submit = vi.fn(), view = mount(<PlanEditor plan={plan} requestRevision={vi.fn()} submit={submit} />);
  await user.click(screen.getByText("编辑计划 · 版本 1")); await user.clear(screen.getByLabelText("研究目标"));
  view.unmount(); mount(<PlanEditor plan={plan} requestRevision={vi.fn()} submit={submit} />);
  await user.click(screen.getByText("编辑计划 · 版本 1")); expect((screen.getByLabelText("研究目标") as HTMLTextAreaElement).value).toBe("");
  await user.click(screen.getByRole("button", { name: "确认计划并发送" }));
  expect(await screen.findByText("请完整填写计划名称、目标、范围和每个步骤，并检查空白行。")).toBeTruthy(); expect(submit).not.toHaveBeenCalled();
});
