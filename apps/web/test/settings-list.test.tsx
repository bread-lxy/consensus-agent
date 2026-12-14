import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import type { ModelPreset, PublicConnection } from "@consensus/web-client";
import { ModelSettings } from "../src/ModelSettings";
import { ModelConnectionForm } from "../src/ModelConnectionForm";
import { ModelPicker } from "../src/ModelPicker";
import { ResearchList } from "../src/ResearchList";

const { client } = vi.hoisted(() => ({ client: {
  connections: vi.fn(), defaultConnection: vi.fn(), presets: vi.fn(), autoStatus: vi.fn(), modelImports: vi.fn(),
  setDefaultConnection: vi.fn(), setConnectionEnabled: vi.fn(), testConnection: vi.fn(), deleteConnection: vi.fn(),
  createConnection: vi.fn(), updateConnection: vi.fn(), discover: vi.fn(), sessions: vi.fn(),
} }));
vi.mock("../src/api", () => ({ client }));
const id = "10000000-0000-4000-8000-000000000001";
const connection: PublicConnection = { id, ownerId: id, source: "custom", name: "我的模型", providerId: "custom-test", modelId: "research-model", api: "openai-completions", baseUrl: "https://example.com/v1", fullUrl: false,
  profile: { contextWindow: 128000, maxTokens: 4096, reasoning: true, thinkingLevel: "high", input: ["text", "image"], source: "manual", pricing: null, compat: { maxTokensField: "max_completion_tokens", supportsDeveloperRole: false } },
  enabled: true, verifiedAt: "2026-12-12T10:00:00Z", createdAt: "2026-12-12T10:00:00Z", updatedAt: "2026-12-12T10:00:00Z", keyConfigured: true };
const presets: ModelPreset[] = [{ id: "openai", name: "OpenAI", api: "openai-responses", regions: [{ id: "global", name: "官方接口", providerId: "openai", baseUrl: "https://api.openai.com/v1", models: [{ id: "research-model", name: "Research", profile: { ...connection.profile, compat: undefined, source: "catalog" } }] }] }];
let queries: QueryClient;
function mount(element: React.ReactNode) { return render(<QueryClientProvider client={queries}><MemoryRouter>{element}</MemoryRouter></QueryClientProvider>); }
beforeEach(() => {
  vi.resetAllMocks();
  queries = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute("open", ""); });
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute("open"); });
  client.connections.mockResolvedValue([connection]); client.defaultConnection.mockResolvedValue({ connectionId: null }); client.presets.mockResolvedValue(presets); client.modelImports.mockResolvedValue([]);
  client.autoStatus.mockResolvedValue({ source: "trial", available: true, displayName: "体验模型", modelId: "trial-model", message: "使用平台共享额度", remainingRequests: 15, remainingMinuteRequests: 2, resetAt: "2026-12-14T00:00:00Z" });
  client.setConnectionEnabled.mockResolvedValue({ ...connection, enabled: false });
  client.updateConnection.mockResolvedValue(connection); client.createConnection.mockResolvedValue(connection); client.setDefaultConnection.mockResolvedValue({ connectionId: id });
});
afterEach(() => { cleanup(); queries.clear(); });

test("模型设置恢复 Auto 来源、平台共享额度和连接启停；启停不调用模型验证", async () => {
  const user = userEvent.setup(); mount(<ModelSettings />);
  expect(await screen.findByText("当前使用：体验模型")).toBeTruthy();
  expect(screen.getByText(/平台共享今日剩余模型请求：15/)).toBeTruthy();
  expect(screen.getByText(/平台共享本分钟剩余请求：2/)).toBeTruthy();
  expect(screen.getByText(/额度恢复时间：/)).toBeTruthy();
  expect(screen.getByText("图像输入")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "禁用模型" }));
  await waitFor(() => expect(client.setConnectionEnabled).toHaveBeenCalledWith(id, { enabled: false, expectedUpdatedAt: connection.updatedAt }));
  expect(client.testConnection).not.toHaveBeenCalled(); expect(client.updateConnection).not.toHaveBeenCalled();
});

test("编辑模型保留原密钥、兼容参数和思考设置，高级选项转换为 Pi 字段", async () => {
  const user = userEvent.setup(), saved = vi.fn();
  mount(<ModelConnectionForm presets={presets} provider={connection} defaultProviderId={null} onSaved={saved} onCancel={() => {}} />);
  await user.type(screen.getByLabelText("模型展示名称（可选）"), "研究专用");
  await user.click(screen.getByText("高级配置"));
  fireEvent.change(screen.getByLabelText("最大输出（Token）"), { target: { value: "8192" } });
  await user.selectOptions(screen.getByLabelText("思考模式"), "disabled");
  await user.click(screen.getByRole("button", { name: "测试并保存" }));
  await waitFor(() => expect(saved).toHaveBeenCalled());
  const [savedId, draft, version] = client.updateConnection.mock.calls[0];
  expect(savedId).toBe(id); expect(version).toBe(connection.updatedAt); expect(draft.apiKey).toBeUndefined();
  expect(draft.profile).toMatchObject({ displayName: "研究专用", maxTokens: 8192, thinkingLevel: "off", input: ["text", "image"], reasoning: true, compat: { maxTokensField: "max_completion_tokens", supportsDeveloperRole: false } });
  expect(client.setDefaultConnection).not.toHaveBeenCalled();
});

test("新建模型默认设置失败后重试不会创建第二个连接", async () => {
  const user = userEvent.setup(), saved = vi.fn(); client.setDefaultConnection.mockRejectedValueOnce(new Error("连接中断"));
  mount(<ModelConnectionForm presets={presets} defaultProviderId={null} onSaved={saved} onCancel={() => {}} />);
  await user.type(screen.getByLabelText("API Key"), "test-only-key");
  fireEvent.change(screen.getByLabelText("模型 ID"), { target: { value: "research-model" } });
  await user.click(screen.getByRole("button", { name: "测试并保存" }));
  expect(await screen.findByText(/模型已保存，更新默认模型失败/)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "测试并保存" }));
  await waitFor(() => expect(saved).toHaveBeenCalled());
  expect(client.createConnection).toHaveBeenCalledTimes(1); expect(client.updateConnection).not.toHaveBeenCalled();
  expect(client.setDefaultConnection).toHaveBeenCalledTimes(2);
  expect(client.createConnection.mock.calls[0][0]).toMatchObject({ source: "builtin", providerId: "openai", regionId: "global", modelId: "research-model", profile: { contextWindow: 128000, maxTokens: 4096, reasoning: true } });
});

test("研究列表显示原问题、截止时间与全量计数，并向服务端传递搜索和状态", async () => {
  const user = userEvent.setup();
  client.sessions.mockResolvedValue({ items: [{ sessionId: id, title: "生成的主题标题", question: "需要核查的研究原问题", status: "waiting_user", informationCutoff: "2026-12-12T00:00:00Z", updatedAt: "2026-12-13T00:00:00Z" }], nextOffset: 30, total: 61, activeCount: 3, matchedTotal: 61 });
  mount(<ResearchList />);
  expect(await screen.findByText("需要核查的研究原问题")).toBeTruthy(); expect(screen.getByText("61 项研究 · 3 项进行中与等待中")).toBeTruthy();
  expect(screen.getByText(/信息截止/)).toBeTruthy(); expect(screen.getByText("等待你的回复")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "下一页" }));
  await waitFor(() => expect(client.sessions.mock.lastCall?.[1]).toBe(30));
  await user.type(screen.getByLabelText("搜索研究任务"), "其他页问题");
  await user.selectOptions(screen.getByLabelText("任务状态筛选"), "finished");
  await waitFor(() => expect(client.sessions.mock.lastCall).toEqual([false, 0, expect.any(AbortSignal), { query: "其他页问题", status: "finished" }]));
});

test("旧模型选单展示来源、能力和不可用状态", async () => {
  client.connections.mockResolvedValue([{ ...connection, enabled: false }]);
  mount(<ModelPicker value="auto" onChange={() => {}} label="研究模型" />);
  const trigger = await screen.findByRole("button", { name: "研究模型" });
  await waitFor(() => expect(trigger.textContent).toContain("体验模型"));
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  expect(await screen.findByText("不可用")).toBeTruthy();
  expect(screen.getByText("平台共享今日剩余请求：15 次")).toBeTruthy();
  expect(screen.getByRole("menuitemradio", { name: /我的模型/ }).getAttribute("aria-disabled")).toBe("true");
});
