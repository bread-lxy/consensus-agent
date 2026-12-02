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
import { api } from "./api";
import { ModelPicker } from "./ModelPicker";
import {
  type AutoModelStatus,
  autoModel,
  type ModelOption,
  type TaskModelBinding,
} from "./modelTypes";

const available: ModelOption = {
  providerId: "verified-provider",
  providerName: "团队模型",
  modelId: "research-model",
  displayName: "研究模型",
  source: "custom",
  status: "available",
  capabilities: {
    streaming: true,
    toolCalling: true,
    longContext: true,
    vision: false,
    reasoning: false,
  },
  verifiedAt: "2026-11-30T00:00:00.000Z",
  selectable: true,
};

function mount(
  disabled = false,
  auto?: AutoModelStatus,
  binding?: TaskModelBinding,
  extraModels: ModelOption[] = [],
) {
  const fetchModels = vi.spyOn(api, "models").mockResolvedValue({
    models: [
      ...extraModels,
      available,
      {
        ...available,
        modelId: "unverified",
        displayName: "未验证模型",
        selectable: false,
        status: "verification_failed",
      },
    ],
    providers: [],
    auto,
  });
  const onChange = vi.fn();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={client}>
      <div
        data-testid="clipping-panel"
        style={{ overflow: "hidden", width: 240 }}
      >
        <ModelPicker
          value={autoModel}
          binding={binding}
          onChange={onChange}
          disabled={disabled}
          compact
        />
      </div>
    </QueryClientProvider>,
  );
  return { ...view, fetchModels, onChange };
}

async function openMenu() {
  const trigger = screen.getByRole("button", { name: "选择模型" });
  trigger.focus();
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  return screen.findByRole("menu", { name: "选择模型" });
}

describe("ModelPicker", () => {
  it("lists local Codex separately from platform and account API models", async () => {
    const codex: ModelOption = {
      ...available,
      providerId: "codex:current-computer",
      providerName: "当前电脑 · Codex CLI",
      modelId: "gpt-6-sol",
      displayName: "gpt-6-sol",
      source: "builtin",
    };
    const platform: ModelOption = {
      ...available,
      providerId: "platform",
      providerName: "平台模型",
      modelId: "platform-model",
      displayName: "平台研究模型",
      source: "builtin",
    };
    const { onChange } = mount(false, undefined, undefined, [codex, platform]);
    await openMenu();
    const codexGroup = await screen.findByRole("group", {
      name: "当前账号 · Codex CLI",
    });
    const option = within(codexGroup).getByRole("menuitemradio", {
      name: /gpt-6-sol/,
    });
    expect(within(option).getByText("Codex CLI")).toBeInTheDocument();
    expect(within(option).queryByText("平台模型")).not.toBeInTheDocument();
    expect(
      within(screen.getByRole("group", { name: "平台模型" })).getAllByRole(
        "menuitemradio",
      ),
    ).toHaveLength(1);
    expect(
      within(screen.getByRole("group", { name: "账户模型" })).getByRole(
        "menuitemradio",
        { name: /研究模型 团队模型/ },
      ),
    ).toBeInTheDocument();
    await userEvent.click(option);
    expect(onChange).toHaveBeenCalledExactlyOnceWith({
      mode: "explicit",
      providerId: codex.providerId,
      modelId: codex.modelId,
      source: "builtin",
    });
  });

  it("renders outside the clipping panel and selects only verified models", async () => {
    const { onChange } = mount();
    const menu = await openMenu();
    expect(screen.getByTestId("clipping-panel")).not.toContainElement(menu);
    const option = await screen.findByRole("menuitemradio", {
      name: /研究模型 团队模型/,
    });
    expect(
      screen.getByRole("menuitemradio", { name: /未验证模型/ }),
    ).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("menuitemradio", { name: /Auto/ })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await userEvent.click(option);
    expect(onChange).toHaveBeenCalledExactlyOnceWith({
      mode: "explicit",
      providerId: available.providerId,
      modelId: available.modelId,
      source: "custom",
    });
    await waitFor(() =>
      expect(screen.queryByRole("menu")).not.toBeInTheDocument(),
    );
    expect(screen.getByRole("button", { name: "选择模型" })).toHaveFocus();
  });

  it("refreshes in place and closes with Escape without changing selection", async () => {
    const { fetchModels, onChange } = mount();
    await openMenu();
    await screen.findByRole("menuitemradio", { name: /研究模型 团队模型/ });
    await waitFor(() =>
      expect(
        screen.getByRole("menuitem", { name: "刷新模型列表" }),
      ).not.toHaveAttribute("aria-disabled", "true"),
    );
    await userEvent.click(
      screen.getByRole("menuitem", { name: "刷新模型列表" }),
    );
    await waitFor(() => expect(fetchModels).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("menu", { name: "选择模型" })).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("menu")).not.toBeInTheDocument(),
    );
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "选择模型" })).toHaveFocus();
  });

  it("does not open or request models while the control is disabled", async () => {
    const { fetchModels } = mount(true);
    const trigger = screen.getByRole("button", { name: "选择模型" });
    expect(trigger).toBeDisabled();
    await userEvent.click(trigger);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(fetchModels).not.toHaveBeenCalled();
  });

  it("shows the resolved Auto model and opens settings from the picker", async () => {
    vi.spyOn(api, "modelProviders").mockResolvedValue({ providers: [] });
    mount(false, {
      available: true,
      source: "custom",
      modelId: "research-model",
      displayName: "账户默认模型",
      message: "使用账户 API。",
    });
    await openMenu();
    await screen.findByText("账户默认模型 · 账户 API");
    expect(screen.getByTitle("Auto · 账户默认模型")).toHaveTextContent(
      "Auto · 账户默认模型",
    );
    await userEvent.click(screen.getByRole("menuitem", { name: "模型设置" }));
    expect(
      await screen.findByRole("dialog", { name: "模型设置" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("explains unavailable Auto without allowing it to be selected", async () => {
    mount(false, {
      available: false,
      source: "trial",
      message: "免费额度已用完，稍后可以继续。",
    });
    await openMenu();
    await screen.findByText("免费额度已用完，稍后可以继续。");
    expect(screen.getByRole("menuitemradio", { name: /Auto/ })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it("keeps a research task's bound model visible after the account default changes", async () => {
    mount(
      false,
      {
        available: true,
        source: "custom",
        modelId: "new-default",
        displayName: "新默认模型",
        message: "新研究使用此模型。",
      },
      {
        providerId: "previous-provider",
        modelId: "previous-model",
        displayName: "本任务原模型",
        source: "custom",
        selectedBy: autoModel,
        boundAt: "2026-11-30T00:00:00.000Z",
      },
    );
    expect(screen.getByRole("button", { name: "选择模型" })).toHaveTextContent(
      "Auto · 本任务原模型",
    );
    await openMenu();
    await screen.findByText("本任务使用：本任务原模型 · 账户 API");
    expect(screen.queryByText("新默认模型 · 账户 API")).not.toBeInTheDocument();
  });
});
