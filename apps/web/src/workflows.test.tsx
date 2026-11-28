// @vitest-environment jsdom
import "./test/setup";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { AuthPage } from "./AuthPage";
import { EvidenceReader, Markdown } from "./components";
import { NewResearch } from "./ResearchList";
import { evaluationProgress, StrategyEvaluations } from "./StrategyEvaluations";
import { evaluation, source, strategy } from "./test/fixtures";

function mount(content: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>{content}</MemoryRouter>
    </QueryClientProvider>,
  );
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

describe("evidence traceability", () => {
  it("preserves table scrolling and citation nodes when live evidence metadata is refreshed", async () => {
    const text = [
      "| 项目 | 依据 |",
      "| --- | --- |",
      `| 内容 | [evidence:${source.id}] |`,
    ].join("\n");
    const { container, rerender } = render(
      <Markdown text={text} evidence={[source]} onEvidence={vi.fn()} />,
    );
    const table = container.querySelector<HTMLElement>(".markdown-table");
    expect(table).not.toBeNull();
    if (!table) throw new Error("Expected a rendered Markdown table");
    const citation = screen.getByRole("button", { name: "证据 1" });
    table.scrollLeft = 137;
    const updated = { ...source, title: "更新后的来源标题" };
    const open = vi.fn();
    rerender(<Markdown text={text} evidence={[updated]} onEvidence={open} />);
    expect(container.querySelector(".markdown-table")).toBe(table);
    expect(table.scrollLeft).toBe(137);
    expect(screen.getByRole("button", { name: "证据 1" })).toBe(citation);
    await userEvent.click(citation);
    expect(open).toHaveBeenCalledWith(updated);
  });

  it("does not insert an evidence button inside an existing link with nested emphasis", () => {
    const { container } = mount(
      <Markdown
        text={`[**[evidence:${source.id}]**](https://example.org/context)`}
        evidence={[source]}
        onEvidence={vi.fn()}
      />,
    );
    expect(screen.getByRole("link")).toHaveAttribute(
      "href",
      "https://example.org/context",
    );
    expect(container.querySelector("a button")).toBeNull();
    expect(container.querySelector("a a")).toBeNull();
  });
  it.each([
    [
      "![测试图像](https://example.org/chart.png)",
      "https://example.org/chart.png",
    ],
    [
      "![测试图像][chart]\n\n[chart]: https://example.org/chart.png",
      "https://example.org/chart.png",
    ],
    [
      "[![测试图像](https://example.org/chart.png)](https://example.org/context)",
      "https://example.org/context",
    ],
  ])(
    "requires an explicit click for external report images: %s",
    (markdown, url) => {
      const fetcher = vi.fn();
      vi.stubGlobal("fetch", fetcher);
      const { container } = mount(<Markdown text={markdown} />);
      expect(container.querySelector("img")).toBeNull();
      expect(container.querySelector("a a")).toBeNull();
      expect(
        screen.getByRole("link", { name: /查看图片.*测试图像/ }),
      ).toHaveAttribute("href", url);
      expect(fetcher).not.toHaveBeenCalled();
    },
  );
  it("opens a real linked reference while preserving references in code and marking missing evidence", async () => {
    const open = vi.fn();
    const missing = "33333333-3333-4333-8333-333333333333";
    const reference = `[evidence:${source.id}]`;
    const content =
      "检验依据 " +
      reference +
      "\n\n" +
      "`" +
      reference +
      "`" +
      "\n\n[evidence:" +
      missing +
      "]";
    const { container } = mount(
      <Markdown text={content} evidence={[source]} onEvidence={open} />,
    );
    await userEvent.click(screen.getByRole("button", { name: "证据 1" }));
    expect(open).toHaveBeenCalledWith(source);
    expect(container.querySelector("code")).toHaveTextContent(reference);
    expect(screen.getByText("未关联的证据")).not.toHaveAttribute("href");
    expect(screen.getAllByRole("button")).toHaveLength(1);
  });
  it("loads saved original text from the evidence endpoint, independently of the excerpt", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValue(
        json({ ...source, content: "完整原始资料包含独立的验证信息。" }),
      );
    vi.stubGlobal("fetch", fetcher);
    mount(<EvidenceReader evidence={source} close={vi.fn()} />);
    expect(
      await screen.findByText("完整原始资料包含独立的验证信息。"),
    ).toBeInTheDocument();
    expect(screen.getByText(source.excerpt)).toBeInTheDocument();
    expect(fetcher).toHaveBeenCalledWith(
      `/api/research/${source.taskId}/evidence/${source.id}`,
      expect.objectContaining({ credentials: "same-origin" }),
    );
    expect(screen.getByRole("button", { name: "复制" })).toBeEnabled();
  });
  it("shows a failed original fetch without presenting the excerpt as full text", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(json({ message: "原文暂时不可读取。" }, 503)),
    );
    const { container } = mount(
      <EvidenceReader evidence={source} close={vi.fn()} />,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "原文暂时不可读取。",
    );
    expect(container.querySelector(".source-content")).toBeNull();
    expect(screen.getByRole("button", { name: "复制" })).toBeDisabled();
  });
});

describe("workspace forms", () => {
  it("does not set a password when confirmation differs", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    mount(<AuthPage session={{ authenticated: false, setupRequired: true }} />);
    await userEvent.type(screen.getByLabelText("用户名"), "研究员");
    await userEvent.type(screen.getByLabelText("密码"), "local-test-password");
    await userEvent.type(
      screen.getByLabelText("确认密码"),
      "different-password",
    );
    await userEvent.click(screen.getByRole("button", { name: "注册并登录" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "两次输入的密码不一致",
    );
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("retains the research question and title when creation fails", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValue(json({ message: "研究服务尚未连接。" }, 503));
    vi.stubGlobal("fetch", fetcher);
    const close = vi.fn();
    mount(<NewResearch close={close} />);
    await userEvent.type(
      screen.getByLabelText(/研究问题/),
      "测试公司成本变化是否偏离公开市场判断",
    );
    await userEvent.type(screen.getByLabelText(/研究名称/), "测试研究名称");
    await userEvent.click(screen.getByRole("button", { name: "开始研究" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "研究服务尚未连接。",
    );
    expect(screen.getByLabelText(/研究问题/)).toHaveValue(
      "测试公司成本变化是否偏离公开市场判断",
    );
    expect(screen.getByLabelText(/研究名称/)).toHaveValue("测试研究名称");
    expect(close).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledWith(
      "/api/research",
      expect.objectContaining({ method: "POST", credentials: "same-origin" }),
    );
  });
});

describe("strategy activation", () => {
  it("counts failed and waiting tasks without calling them completed", () => {
    expect(evaluationProgress(evaluation())).toEqual({
      total: 4,
      completed: 2,
      stopped: 1,
      waiting: 1,
      settled: 3,
    });
  });
  it("shows the server refusal and disables activation until every requirement passes", async () => {
    const inspection = evaluation();
    const fetcher = vi.fn(async (path: string) =>
      json(
        path.includes("/evaluations/")
          ? inspection
          : { runs: [inspection.run] },
      ),
    );
    vi.stubGlobal("fetch", fetcher);
    mount(<StrategyEvaluations strategy={strategy} />);
    expect(
      await screen.findByText("存在缺失的真实任务成绩，不能启用策略。"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "启用此候选策略" }),
    ).toBeDisabled();
    expect(
      fetcher.mock.calls.every(([path]) => !path.endsWith("/activate")),
    ).toBe(true);
  });
  it("submits the checked run and displays a later server rejection", async () => {
    const inspection = evaluation(true);
    const fetcher = vi.fn(async (path: string) => {
      if (path.endsWith("/activate"))
        return json({ message: "当前有效父策略已变更，需要重新评测。" }, 409);
      return json(
        path.includes("/evaluations/")
          ? inspection
          : { runs: [inspection.run] },
      );
    });
    vi.stubGlobal("fetch", fetcher);
    mount(<StrategyEvaluations strategy={strategy} />);
    await userEvent.click(
      await screen.findByRole("button", { name: "启用此候选策略" }),
    );
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "当前有效父策略已变更，需要重新评测。",
      ),
    );
    expect(fetcher).toHaveBeenCalledWith(
      "/api/strategies/candidate-test/activate",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ runId: "run-test" }),
        credentials: "same-origin",
      }),
    );
  });
});
