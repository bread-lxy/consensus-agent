import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { api } from "./api";
import { ModelPicker } from "./ModelPicker";
import { autoModel, type ModelOption } from "./modelTypes";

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

function mount(disabled = false) {
  const fetchModels = vi.spyOn(api, "models").mockResolvedValue({
    models: [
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
});
