import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { api, type CodexConnectorSummary } from "./api";
import { ModelSettings } from "./ModelSettings";
import type { AutoModelStatus, ModelProviderSummary } from "./modelTypes";

const saved: ModelProviderSummary = {
  id: "personal-model",
  name: "My gateway",
  protocol: "openai_compatible",
  adapter: "generic",
  baseUrl: "https://models.example/custom/chat/completions?version=2",
  fullUrl: true,
  modelId: "my-model",
  displayName: "研究模型",
  keyConfigured: true,
  enabled: true,
  status: "available",
  verifiedAt: "2026-11-30T00:00:00.000Z",
  lastError: null,
  capabilities: {
    streaming: true,
    toolCalling: true,
    longContext: false,
    vision: false,
    reasoning: false,
  },
};

function mount(
  providers: ModelProviderSummary[] = [],
  auto: AutoModelStatus = {
    available: false,
    source: "none",
    message: "平台体验尚未配置，请添加账户模型。",
  },
  connectors: CodexConnectorSummary[] = [],
) {
  vi.spyOn(api, "codexConnectors").mockResolvedValue({ connectors });
  vi.spyOn(api, "modelProviders").mockResolvedValue({ providers });
  vi.spyOn(api, "models").mockResolvedValue({
    models: [],
    defaultProviderId: providers[0]?.id ?? null,
    auto,
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const invalidate = vi.spyOn(client, "invalidateQueries");
  render(
    <QueryClientProvider client={client}>
      <ModelSettings open onOpenChange={vi.fn()} />
    </QueryClientProvider>,
  );
  return { invalidate, client };
}

describe("ModelSettings", () => {
  it("discovers a regional provider model and saves capability overrides as the Auto default", async () => {
    const discovery = vi.spyOn(api, "discoverModels").mockResolvedValue({
      models: [
        {
          id: "research-qwen",
          name: "Qwen",
          profile: {
            contextWindow: 131072,
            maxOutputTokens: 8192,
            source: "provider",
          },
        },
      ],
    });
    const save = vi
      .spyOn(api, "validateAndSaveModelProvider")
      .mockResolvedValue({ provider: saved, test: { ok: true } });
    const preference = vi
      .spyOn(api, "setDefaultModel")
      .mockResolvedValue({ defaultProviderId: saved.id });
    const { invalidate } = mount();
    await screen.findByText("平台体验尚未配置，请添加账户模型。");
    await userEvent.click(screen.getByRole("button", { name: "添加模型" }));
    const presets = screen.getByRole("combobox", { name: "服务商" });
    expect(presets.querySelectorAll("option")).toHaveLength(7);
    await userEvent.selectOptions(presets, "alibaba");
    await userEvent.selectOptions(
      screen.getByRole("combobox", { name: /服务地区/ }),
      "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    );
    expect(screen.getByRole("textbox", { name: "请求地址" })).toHaveValue(
      "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    );
    expect(
      screen.getByText(
        "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions",
      ),
    ).toBeInTheDocument();
    await userEvent.type(
      screen.getByPlaceholderText("填写服务商提供的 API Key"),
      "test-only-key",
    );
    await userEvent.click(screen.getByRole("button", { name: "读取可用模型" }));
    await screen.findByText(/已读取 1 个模型/);
    expect(discovery).toHaveBeenCalledWith(
      expect.objectContaining({ adapter: "alibaba", apiKey: "test-only-key" }),
    );
    fireEvent.change(screen.getByRole("combobox", { name: "模型 ID" }), {
      target: { value: "research-qwen" },
    });
    expect(screen.getByText("能力配置：服务商返回")).toBeInTheDocument();
    await userEvent.click(screen.getByText("高级配置"));
    fireEvent.change(
      screen.getByRole("spinbutton", { name: "最大输出（Token）" }),
      { target: { value: "4096" } },
    );
    await userEvent.selectOptions(
      screen.getByRole("combobox", { name: "输出长度参数" }),
      "max_completion_tokens",
    );
    await userEvent.click(screen.getByRole("button", { name: "测试并保存" }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        adapter: "alibaba",
        modelId: "research-qwen",
        fullUrl: false,
        profile: expect.objectContaining({
          contextWindow: 131072,
          maxOutputTokens: 4096,
          tokenParameter: "max_completion_tokens",
          source: "manual",
        }),
      }),
    );
    await waitFor(() => expect(preference).toHaveBeenCalledWith(saved.id));
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["runtime"] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["models"] });
  });

  it("edits an exact endpoint using the encrypted stored key without requesting it from the browser", async () => {
    const discovery = vi
      .spyOn(api, "discoverModels")
      .mockResolvedValue({ models: [], message: "此接口未提供模型列表。" });
    const update = vi
      .spyOn(api, "updateModelProvider")
      .mockResolvedValue({ provider: saved });
    vi.spyOn(api, "setDefaultModel").mockResolvedValue({
      defaultProviderId: saved.id,
    });
    mount([saved]);
    await userEvent.click(
      await screen.findByRole("button", { name: "编辑模型" }),
    );
    expect(screen.getByPlaceholderText("留空保留已保存的密钥")).toHaveValue("");
    expect(screen.getByText(saved.baseUrl)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "读取可用模型" }));
    await screen.findByText(/服务商没有返回模型列表/);
    expect(discovery).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: saved.id,
        fullUrl: true,
        baseUrl: saved.baseUrl,
      }),
    );
    expect(discovery.mock.calls[0]?.[0]).not.toHaveProperty("apiKey");
    fireEvent.change(screen.getByRole("combobox", { name: "模型 ID" }), {
      target: { value: "next-model" },
    });
    await userEvent.click(screen.getByRole("button", { name: "测试并保存" }));
    await waitFor(() => expect(update).toHaveBeenCalledOnce());
    expect(update.mock.calls[0]?.[1]).not.toHaveProperty("apiKey");
    expect(update.mock.calls[0]?.[1]).toMatchObject({
      modelId: "next-model",
      fullUrl: true,
      baseUrl: saved.baseUrl,
    });
  });

  it("shows exhausted trial quota, reset time, and a real research example", async () => {
    mount([], {
      available: false,
      source: "trial",
      modelId: "trial-model:free",
      remainingRequests: 0,
      resetAt: "2026-12-01T00:00:00.000Z",
      message: "今日体验额度已用完，任务已保存。",
    });
    await screen.findByText("今日体验额度已用完，任务已保存。");
    expect(screen.getByText("Auto 暂不可用")).toBeInTheDocument();
    expect(screen.getByText(/平台今日剩余模型请求：0 次/)).toBeInTheDocument();
    expect(screen.getByText(/额度恢复时间/)).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "查看真实研究示例" }),
    ).toHaveAttribute("href", "/report-demo/");
  });

  it("removes previous advanced overrides when their controls return to automatic", async () => {
    const configured = {
      ...saved,
      profile: {
        maxOutputTokens: 4096,
        tokenParameter: "max_completion_tokens" as const,
        thinking: "enabled" as const,
        reasoningEffort: "high",
        source: "manual" as const,
      },
    };
    const update = vi
      .spyOn(api, "updateModelProvider")
      .mockResolvedValue({ provider: saved });
    vi.spyOn(api, "setDefaultModel").mockResolvedValue({
      defaultProviderId: saved.id,
    });
    mount([configured]);
    await userEvent.click(
      await screen.findByRole("button", { name: "编辑模型" }),
    );
    await userEvent.click(screen.getByText("高级配置"));
    fireEvent.change(
      screen.getByRole("spinbutton", { name: "最大输出（Token）" }),
      { target: { value: "" } },
    );
    await userEvent.selectOptions(
      screen.getByRole("combobox", { name: "输出长度参数" }),
      "auto",
    );
    await userEvent.selectOptions(
      screen.getByRole("combobox", { name: "思考模式" }),
      "auto",
    );
    await userEvent.clear(screen.getByRole("textbox", { name: /推理强度/ }));
    await userEvent.click(screen.getByRole("button", { name: "测试并保存" }));
    await waitFor(() => expect(update).toHaveBeenCalledOnce());
    expect(update.mock.calls[0]?.[1].profile).toEqual({});
  });
});

describe("Codex account connections", () => {
  const connector: CodexConnectorSummary = {
    id: "desktop-connection",
    name: "我的研究电脑",
    online: true,
    authenticated: true,
    models: [{ id: "gpt-6-sol", displayName: "gpt-6-sol" }],
    statusMessage: "Codex 已连接",
  };

  it("creates a temporary pairing code without collecting ChatGPT credentials", async () => {
    const create = vi.spyOn(api, "createCodexPairing").mockResolvedValue({
      code: "one-time-pairing-code-for-test",
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    });
    const user = userEvent.setup();
    const copy = vi.spyOn(navigator.clipboard, "writeText");
    mount();
    await user.click(await screen.findByRole("button", { name: "生成连接码" }));
    expect(create).toHaveBeenCalledOnce();
    const code = await screen.findByRole("textbox", { name: "一次性连接码" });
    expect(code).toHaveValue("one-time-pairing-code-for-test");
    expect(code).toHaveAttribute("readonly");
    await user.click(screen.getByRole("button", { name: "复制连接码" }));
    expect(copy).toHaveBeenCalledWith("one-time-pairing-code-for-test");
    expect(
      screen.queryByPlaceholderText("填写服务商提供的 API Key"),
    ).not.toBeInTheDocument();
    expect(screen.getByText(/ChatGPT 登录凭证留在本机/)).toBeInTheDocument();
  });

  it("shows the account's actual models and refreshes the picker when the connector goes offline", async () => {
    const { client, invalidate } = mount([], undefined, [connector]);
    expect(await screen.findByText("我的研究电脑")).toBeInTheDocument();
    expect(screen.getByText("gpt-6-sol")).toBeInTheDocument();
    expect(screen.getByText("已连接")).toBeInTheDocument();
    invalidate.mockClear();
    client.setQueryData(["codex-connectors"], {
      connectors: [
        { ...connector, online: false, lastSeenAt: "2026-12-02T04:00:00Z" },
      ],
    });
    await screen.findByText("离线");
    expect(
      screen.queryByLabelText("我的研究电脑 可用模型"),
    ).not.toBeInTheDocument();
    await waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ["models"] }),
    );
  });

  it("requires confirmation naming the exact computer before revoking", async () => {
    const revoke = vi
      .spyOn(api, "revokeCodexConnector")
      .mockResolvedValue({ revoked: true });
    mount([], undefined, [connector]);
    await userEvent.click(
      await screen.findByRole("button", { name: "撤销 我的研究电脑 的连接" }),
    );
    const confirmation = screen.getByRole("group", {
      name: "确认撤销 我的研究电脑",
    });
    expect(revoke).not.toHaveBeenCalled();
    expect(
      within(confirmation).getByText(/该电脑将不能继续执行/),
    ).toBeInTheDocument();
    await userEvent.click(
      within(confirmation).getByRole("button", { name: "取消" }),
    );
    expect(revoke).not.toHaveBeenCalled();
    await userEvent.click(
      screen.getByRole("button", { name: "撤销 我的研究电脑 的连接" }),
    );
    await userEvent.click(screen.getByRole("button", { name: "确认撤销" }));
    await waitFor(() =>
      expect(revoke).toHaveBeenCalledWith(
        "desktop-connection",
        expect.anything(),
      ),
    );
  });

  it("marks expired codes and requires generating a fresh code", async () => {
    vi.spyOn(api, "createCodexPairing").mockResolvedValue({
      code: "expired-code",
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });
    mount();
    await userEvent.click(
      await screen.findByRole("button", { name: "生成连接码" }),
    );
    expect(
      await screen.findByText("连接码已过期，请重新生成。"),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "复制连接码" })).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "重新生成连接码" }),
    ).toBeEnabled();
  });
});
