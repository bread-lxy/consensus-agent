import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "./api";
import { Markdown } from "./components";
import type { ResearchFigure } from "./researchTypes";
import { source } from "./test/fixtures";

const id = "33333333-3333-4333-8333-333333333333";
const figure: ResearchFigure = {
  id,
  taskId: source.taskId,
  title: "收入对比",
  type: "bar",
  unit: "万元",
  period: "2025至2026年",
  width: 1008,
  height: 680,
  createdAt: "2026-12-01T00:00:00Z",
  reference: `[figure:${id}]`,
  points: [
    {
      label: "2025年",
      calculationId: "first",
      value: "100",
      evidenceIds: [source.id],
    },
    {
      label: "2026年",
      calculationId: "second",
      value: "110",
      evidenceIds: [source.id],
    },
  ],
  sources: [source],
};
const originalCreate = URL.createObjectURL,
  originalRevoke = URL.revokeObjectURL;
afterEach(() => {
  URL.createObjectURL = originalCreate;
  URL.revokeObjectURL = originalRevoke;
});
function mount(text: string) {
  const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    }),
    open = vi.fn();
  const view = render(
    <QueryClientProvider client={client}>
      <Markdown text={text} evidence={[source]} onEvidence={open} />
    </QueryClientProvider>,
  );
  return { ...view, open };
}
describe("report figures", () => {
  it("loads a registered figure through authenticated APIs and releases its blob URL", async () => {
    vi.spyOn(api, "figure").mockResolvedValue(figure);
    const image = vi
      .spyOn(api, "figureImage")
      .mockResolvedValue(new Blob(["png"], { type: "image/png" }));
    URL.createObjectURL = vi.fn(() => "blob:test-research-figure");
    URL.revokeObjectURL = vi.fn();
    const view = mount(figure.reference);
    expect(
      await screen.findByRole("img", { name: "收入对比" }),
    ).toHaveAttribute("src", "blob:test-research-figure");
    expect(image).toHaveBeenCalledWith(source.taskId, id);
    expect(
      screen.getByText("期间：2025至2026年 · 单位：万元"),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getAllByRole("button", { name: "证据 1" })[0] as HTMLElement,
    );
    expect(view.open).toHaveBeenCalledWith(source);
    view.unmount();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(
      "blob:test-research-figure",
    );
  });
  it("keeps code markers and external images from starting figure requests", async () => {
    const fetch = vi.spyOn(api, "figure");
    mount(
      `\`\`\`markdown\n${figure.reference}\n\`\`\`\n\n![外部图片](https://example.org/untrusted.png)`,
    );
    await waitFor(() =>
      expect(
        screen.getByRole("link", { name: "查看图片 · 外部图片" }),
      ).toBeInTheDocument(),
    );
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(fetch).not.toHaveBeenCalled();
  });
});
