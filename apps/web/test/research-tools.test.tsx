import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ResearchTools } from "../src/ResearchTools";
import type { ResearchToolSettings } from "@consensus/web-client";

const { client } = vi.hoisted(() => ({ client: { toolSettings: vi.fn(), saveToolSettings: vi.fn() } }));
vi.mock("../src/api", () => ({ client }));
let queries: QueryClient;
const settings = (): ResearchToolSettings => ({ mode: "platform", defaultSearch: "tavily", providers: { tavily: { enabled: false, keyConfigured: true }, exa: { enabled: false, keyConfigured: false }, firecrawl: { enabled: false, keyConfigured: false } },
  secUserAgent: null, limits: { modelRequests: null, toolCalls: null, calculations: null, maxDurationMs: null }, platform: { search: "tavily", calculations: true } });
beforeEach(() => { vi.resetAllMocks(); queries = new QueryClient({ defaultOptions: { queries: { retry: false } } }); client.toolSettings.mockResolvedValue(settings()); });
afterEach(() => { cleanup(); queries.clear(); });
function mount() { return render(<QueryClientProvider client={queries}><ResearchTools /></QueryClientProvider>); }

test("旧研究工具设置结构保留；选择个人服务并保存真实 Pi 额度，空密钥保留", async () => {
  const user = userEvent.setup(); client.saveToolSettings.mockResolvedValue({ ...settings(), mode: "personal" }); mount();
  await screen.findByRole("heading", { name: "搜索与网页读取" });
  expect(document.querySelectorAll(".research-provider-row")).toHaveLength(3);
  await user.selectOptions(screen.getByLabelText("搜索服务来源"), "personal");
  await user.click(screen.getByLabelText("启用 Tavily"));
  await user.type(screen.getByLabelText("模型请求次数上限"), "12");
  await user.type(screen.getByLabelText("执行时长（分钟）"), "15");
  await user.click(screen.getByRole("button", { name: "保存设置" }));
  await waitFor(() => expect(client.saveToolSettings).toHaveBeenCalled());
  const input = client.saveToolSettings.mock.calls[0]![0];
  expect(input.mode).toBe("personal"); expect(input.providers.tavily).toEqual({ enabled: true });
  expect(input.limits.modelRequests).toBe(12); expect(input.limits.maxDurationMs).toBe(900000);
  expect(await screen.findByText("设置已保存")).toBeTruthy();
});

test("密钥移除必须显式提交；保存错误显示且保留编辑", async () => {
  const user = userEvent.setup(); client.saveToolSettings.mockRejectedValue(new Error("服务暂时不可用")); mount();
  await user.click(await screen.findByRole("button", { name: "移除 Tavily 密钥" }));
  await user.type(screen.getByLabelText("Exa API Key"), "new-exa-test-key");
  await user.click(screen.getByRole("button", { name: "保存设置" }));
  expect((await screen.findByRole("alert")).textContent).toContain("服务暂时不可用");
  const input = client.saveToolSettings.mock.calls[0]![0];
  expect(input.providers.tavily.apiKey).toBeNull(); expect(input.providers.exa.apiKey).toBe("new-exa-test-key");
  expect((screen.getByLabelText("Exa API Key") as HTMLInputElement).value).toBe("new-exa-test-key");
  expect((screen.getByRole("button", { name: "保存设置" }) as HTMLButtonElement).disabled).toBe(false);
});
