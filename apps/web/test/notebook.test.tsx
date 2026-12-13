import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ResearchNotebookState } from "@consensus/web-client";
import { ResearchNotebook } from "../src/ResearchNotebook";
import { ResultSession } from "../src/result-components";

const { notebook } = vi.hoisted(() => ({ notebook: vi.fn() }));
vi.mock("../src/api", () => ({ client: { notebook } }));
let queries: QueryClient;
const empty = (): ResearchNotebookState => ({ sessionId: "session", version: 0, run: null, samplingPlans: [], work: null, propositions: [], investigations: [], sourceLinks: [], audits: [], calculations: [], searches: [], usage: null });
const evidence = [{ id: "m1", title: "原始公开资料", publisher: "真实机构", kind: "source" }];
beforeEach(() => { notebook.mockReset(); queries = new QueryClient({ defaultOptions: { queries: { retry: false } } }); });
afterEach(() => { cleanup(); queries.clear(); });
function mount(value: ResearchNotebookState, mode: "research" | "audits" = "research", open = vi.fn()) {
  notebook.mockResolvedValue(value);
  render(<QueryClientProvider client={queries}><ResultSession value={{ sessionId: "session", openMaterial: open }}><ResearchNotebook sessionId="session" evidence={evidence} openEvidence={item => open(item.id)} openMaterial={open} mode={mode} /></ResultSession></QueryClientProvider>);
  return open;
}
test("保留旧检索和计算表格，真实Python代码、文件和未注明属性可阅读", async () => {
  const state = empty(); state.searches = [{ id: "m2", createdAt: "2026-12-13T00:00:00Z", sequence: 1, query: "开放资料", provider: "tavily", status: "succeeded", results: [{ title: "公开来源", url: "https://example.com" }] }];
  state.calculations = [{ id: "m3", createdAt: "2026-12-13T00:00:00Z", title: "统计样本", code: "print(len(data))", execution: "succeeded", logs: "12", evidenceIds: ["m1"], files: [{ name: "counts.csv", status: "saved", material_id: "m4" }], cleanup: "delete_accepted" }];
  const open = mount(state), user = userEvent.setup();
  expect(await screen.findByRole("heading", { name: "计算记录 1" })).toBeTruthy();
  expect(document.querySelector(".research-calculations")).toBeTruthy();
  await user.click(screen.getByText("检索记录"));
  expect(screen.getByText("未标注用途")).toBeTruthy();
  await user.click(screen.getByText("Python 代码")); expect(screen.getByText("print(len(data))")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "counts.csv" })); expect(open).toHaveBeenCalledWith("m4");
  expect(screen.getByText("未注明期间")).toBeTruthy(); expect(screen.getByText("未注明单位")).toBeTruthy();
  expect(screen.getByText("尚未提供研究覆盖记录。")).toBeTruthy();
});
test("只保存命题与来源关系仍显示原有章节；最近运行计数不作为累计用量", async () => {
  const state = empty(); state.propositions = [{ id: "m2:0", createdAt: "2026-12-13T00:00:00Z", label: "待调查命题", scope: { entity: "样本" } }];
  state.sourceLinks = [{ id: "m3:0", createdAt: "2026-12-13T00:00:00Z", evidenceId: "m1", originalEvidenceId: "m4", relationship: "quotes", basis: "明确注明出处", proofQuote: "出处原文" }];
  state.run = { id: "run", prompt: "研究", startedAt: "2026-12-13T00:00:00Z", status: "completed", used: { modelRequests: 2, toolCalls: 1, calculations: 0 }, limits: {}, hardLimits: {} };
  mount(state);
  expect(await screen.findByText("命题口径")).toBeTruthy(); expect(screen.getByText("来源关系")).toBeTruthy();
  expect(screen.getByText("2 次模型请求 · 1 次工具调用")).toBeTruthy(); expect(screen.queryByText("累计执行")).toBeNull();
  expect(screen.queryByText(/此研究尚未保存/)).toBeNull();
});
test("核查保留最新与历史记录，点击原文打开准确材料行号", async () => {
  const state = empty(); state.audits = [1, 2].map(revision => ({ id: `audit${revision}`, createdAt: "2026-12-13T00:00:00Z", assessmentId: `m${revision + 1}`, revision, statement: `判断${revision}`, verdict: "uncertain", reason: "还需核实", evidenceLocations: [{ materialId: "m1", startLine: 19, endLine: 20, quote: "原文片段" }] }));
  const open = mount(state, "audits"), user = userEvent.setup();
  expect(await screen.findByText("判断2")).toBeTruthy(); expect(screen.getByText("以下为 Agent 保存的自查记录。")).toBeTruthy();
  await user.click(screen.getAllByRole("button", { name: "原始公开资料" })[0]!); expect(open).toHaveBeenCalledWith("m1", 19);
  await user.click(screen.getByText("历史论断核查 · 1 条")); expect(screen.getByText("判断1")).toBeTruthy();
});
