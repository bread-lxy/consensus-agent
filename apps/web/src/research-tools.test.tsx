import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { api } from "./api";
import { ResearchNotebook } from "./ResearchNotebook";
import { ResearchTools } from "./ResearchTools";
import type { ResearchState, ResearchToolSettings } from "./researchTypes";
import { source } from "./test/fixtures";

const settings: ResearchToolSettings = {
  providers: {
    tavily: { enabled: true, keyConfigured: true },
    exa: { enabled: false, keyConfigured: false },
    firecrawl: { enabled: false, keyConfigured: false },
  },
  secUserAgent: null,
  doclingEnabled: false,
  limits: {
    maxTokens: 500000,
    maxToolCalls: 150,
    maxDurationMs: 3600000,
    subagentConcurrency: 3,
  },
};
const empty: ResearchState = {
  version: 2,
  samplingPlans: [],
  propositions: [],
  searches: [],
  sourceLinks: [],
  work: null,
  outline: null,
  investigations: [],
  audits: [],
  calculations: [],
  usage: null,
};
function mount(ui: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>{ui}</QueryClientProvider>,
  );
}
async function tools() {
  vi.spyOn(api, "toolSettings").mockResolvedValue(structuredClone(settings));
  mount(<ResearchTools />);
  await screen.findByLabelText("Tavily API Key");
}
function notebook(
  state: ResearchState,
  mode: "research" | "audits" = "research",
) {
  vi.spyOn(api, "researchState").mockResolvedValue(state);
  const open = vi.fn();
  mount(
    <ResearchNotebook
      taskId={source.taskId}
      mode={mode}
      evidence={[source]}
      openEvidence={open}
    />,
  );
  return open;
}

describe("Research tools settings", () => {
  it("preserves configured secrets when changing execution limits", async () => {
    const save = vi.spyOn(api, "saveToolSettings").mockResolvedValue(settings);
    await tools();
    expect(screen.getByLabelText("Tavily API Key")).toHaveValue("");
    fireEvent.change(screen.getByLabelText("工具调用上限"), {
      target: { value: "200" },
    });
    fireEvent.change(screen.getByLabelText("执行时长（分钟）"), {
      target: { value: "90" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存设置" }));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    const input = save.mock.calls[0]?.[0];
    expect(input?.providers?.tavily).toEqual({ enabled: true });
    expect(input?.providers?.exa).not.toHaveProperty("apiKey");
    expect(input?.limits).toMatchObject({
      maxToolCalls: 200,
      maxDurationMs: 5400000,
    });
    expect(await screen.findByText("设置已保存")).toBeInTheDocument();
  });
  it("removes only an explicitly selected secret and supports undo before saving", async () => {
    const clearedSettings = structuredClone(settings);
    clearedSettings.providers.tavily.keyConfigured = false;
    const save = vi
      .spyOn(api, "saveToolSettings")
      .mockResolvedValue(clearedSettings);
    await tools();
    fireEvent.click(screen.getByRole("button", { name: "移除 Tavily 密钥" }));
    expect(screen.getByText("保存后移除")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "撤销移除 Tavily 密钥" }),
    );
    expect(screen.queryByText("保存后移除")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "移除 Tavily 密钥" }));
    fireEvent.click(screen.getByRole("button", { name: "保存设置" }));
    await waitFor(() => expect(save).toHaveBeenCalled());
    expect(save.mock.calls[0]?.[0].providers).toEqual({
      tavily: { enabled: true, apiKey: null },
      exa: { enabled: false },
      firecrawl: { enabled: false },
    });
    await screen.findByText("设置已保存");
    expect(
      screen.queryByRole("button", { name: "移除 Tavily 密钥" }),
    ).not.toBeInTheDocument();
  });
  it("saves a new provider key and clears the input after success", async () => {
    const saved = structuredClone(settings);
    saved.providers.exa = { enabled: true, keyConfigured: true };
    const save = vi.spyOn(api, "saveToolSettings").mockResolvedValue(saved);
    await tools();
    fireEvent.click(screen.getByLabelText("启用 Exa"));
    fireEvent.change(screen.getByLabelText("Exa API Key"), {
      target: { value: " test-only-exa-key " },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存设置" }));
    await screen.findByText("设置已保存");
    expect(save.mock.calls[0]?.[0].providers?.exa).toEqual({
      enabled: true,
      apiKey: "test-only-exa-key",
    });
    expect(screen.getByLabelText("Exa API Key")).toHaveValue("");
    expect(screen.getAllByText("密钥已配置")).toHaveLength(2);
  });
  it("retains unsaved inputs after a failed save", async () => {
    vi.spyOn(api, "saveToolSettings").mockRejectedValue(
      new Error("研究服务暂时不可用"),
    );
    await tools();
    fireEvent.change(screen.getByLabelText("Tavily API Key"), {
      target: { value: "test-only-key" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存设置" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "研究服务暂时不可用",
    );
    expect(screen.getByLabelText("Tavily API Key")).toHaveValue(
      "test-only-key",
    );
    expect(screen.getByRole("button", { name: "保存设置" })).toBeEnabled();
  });
});

describe("Research notebook", () => {
  it("renders a legacy task without inventing missing records", async () => {
    notebook(empty);
    expect(
      await screen.findByText(
        "此任务尚未记录采样计划与调查明细，已有证据仍可查看。",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("研究覆盖")).not.toBeInTheDocument();
  });
  it("shows original source positions and opens the associated evidence", async () => {
    const open = notebook(
      {
        ...empty,
        audits: [
          {
            id: "audit",
            createdAt: "2026-12-01T00:00:00Z",
            assessmentId: "assessment",
            revision: 12,
            statement: "收入增长缺少统一口径",
            verdict: "insufficient",
            reason: "样本覆盖不同期间，需要补充同期数据。",
            evidenceLocations: [
              {
                evidenceId: source.id,
                quote: "该报告的统计期为截至九月的十二个月。",
                page: 7,
              },
            ],
          },
        ],
      },
      "audits",
    );
    expect(await screen.findByText("依据不足")).toBeInTheDocument();
    expect(screen.getByText("第 7 页")).toBeInTheDocument();
    expect(
      screen.getByText("该报告的统计期为截至九月的十二个月。"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: source.title }));
    expect(open).toHaveBeenCalledWith(source);
  });
  it("keeps coverage gaps and failed counter searches visible and rejects unsafe links", async () => {
    notebook({
      ...empty,
      work: {
        version: 2,
        summary: "官方披露已收集，研究机构样本仍然不足。",
        unresolved: ["统计期间需要核对"],
        contradictions: [],
        rejectedHypotheses: [],
        nextActions: [],
        coverage: [
          {
            dimension: "actor",
            item: "研究机构",
            status: "missing",
            evidenceIds: [],
            searchIds: ["search-1"],
            note: "检索请求失败，尚未取得相关原文。",
          },
        ],
      },
      searches: [
        {
          id: "search-1",
          createdAt: "2026-12-01T00:00:00Z",
          sequence: 1,
          provider: "tavily",
          query: "设备需求 反对观点",
          purpose: "counter_evidence",
          status: "failed",
          error: "服务调用达到限额",
          results: [
            { title: "不可信地址", url: "javascript:alert(1)" },
            { title: "原始公告", url: "https://example.org/filing" },
          ],
        },
      ],
      usage: {
        toolCalls: 8,
        tokens: { main: 1200, child: 300 },
        elapsedMs: 120000,
      },
    });
    expect(await screen.findByText("尚未覆盖")).toBeInTheDocument();
    expect(screen.getByText("服务调用达到限额")).toBeInTheDocument();
    expect(screen.getByText("1,500")).toBeInTheDocument();
    const records = screen.getByText("检索记录").closest("details");
    if (!records) throw new Error("Missing search records");
    fireEvent.click(within(records).getByText("检索记录"));
    fireEvent.click(within(records).getByText("查看发现的资料"));
    expect(screen.getByRole("link", { name: "原始公告" })).toHaveAttribute(
      "href",
      "https://example.org/filing",
    );
    expect(
      screen.queryByRole("link", { name: "不可信地址" }),
    ).not.toBeInTheDocument();
  });
  it("shows calculation inputs, precision, units, and evidence", async () => {
    const open = notebook({
      ...empty,
      calculations: [
        {
          id: "calc",
          createdAt: "2026-12-01T00:00:00Z",
          operation: "sum",
          values: ["9007199254740993", "1"],
          result: "9007199254740994",
          unit: "元",
          evidenceIds: [source.id],
        },
      ],
    });
    const table = await screen.findByRole("table", {
      name: "计算结果、输入值、单位与原始来源",
    });
    expect(within(table).getByText("9007199254740994")).toBeInTheDocument();
    expect(within(table).getByText("元")).toBeInTheDocument();
    fireEvent.click(within(table).getByRole("button", { name: "证据 1" }));
    expect(open).toHaveBeenCalledWith(source);
  });
});
