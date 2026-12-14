import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { Evaluations } from "../src/evaluations/Evaluations";

const { client } = vi.hoisted(() => ({ client: { connections: vi.fn(), evaluations: vi.fn(), startEvaluation: vi.fn() } }));
vi.mock("../src/api", () => ({ client }));
let queries: QueryClient;
beforeEach(() => {
  vi.resetAllMocks();
  queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.evaluations.mockResolvedValue({ full: true, runs: [], commit: "abc", trial: { available: true, modelId: "free", message: "免费" },
    budgets: { quick: 4, development: 24, full: 86, live: 98 }, search: "tavily" });
  client.connections.mockResolvedValue(["model-a", "model-b"].map(id => ({ id, modelId: id, name: id, enabled: true, verifiedAt: "now", keyConfigured: true })));
  client.startEvaluation.mockRejectedValue(new Error("模型暂不可用"));
});
afterEach(() => { cleanup(); queries.clear(); });
function mount() {
  render(<QueryClientProvider client={queries}><MemoryRouter><Evaluations /></MemoryRouter></QueryClientProvider>);
  return userEvent.setup();
}

test("快速体验不会隐式改用个人连接，切换题集后可返回原来的体验选项", async () => {
  const user = mount();
  await user.click(await screen.findByRole("button", { name: /开发评测/ }));
  await user.click(screen.getByRole("button", { name: /快速体验/ }));
  expect(screen.getByText("最多 4 次模型请求")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "开始评测" }));
  expect(await screen.findByText("模型暂不可用")).toBeTruthy();
  expect(client.startEvaluation).toHaveBeenCalledWith({ suite: "quick", live: false, models: [], judge: undefined, baseline: undefined });
});

test("完整题集双模型共用评审，联网需要明确选择，提交前显示总量", async () => {
  const user = mount();
  await user.click(await screen.findByRole("button", { name: /完整评测/ }));
  await user.selectOptions(screen.getByLabelText("评测方式"), "pair");
  expect(screen.getByText("最多 172 次模型请求")).toBeTruthy();
  await user.click(screen.getByRole("checkbox", { name: /联网研究/ }));
  expect(screen.getByText("最多 196 次模型请求")).toBeTruthy();
  await user.selectOptions(screen.getByLabelText("评审模型"), "model-b");
  await user.click(screen.getByRole("button", { name: "开始对比" }));
  await waitFor(() => expect(client.startEvaluation).toHaveBeenCalledWith({ suite: "full", live: true, models: ["model-a", "model-b"], judge: "model-b", baseline: undefined }));
});
