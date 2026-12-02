import type { EvolutionOverview, EvolutionRun } from "@consensus/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { AccountContext } from "./account";
import { Evolution } from "./Evolution";
import { evolutionApi } from "./evolution-api";
import {
  evolutionFixture,
  evolutionId,
  testCandidate,
  testEvaluation,
  testRevision,
  testRun,
} from "./test/evolution-fixtures";

function mount(data: EvolutionOverview = evolutionFixture()) {
  const overview = vi.spyOn(evolutionApi, "overview").mockResolvedValue(data);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const result = render(
    <QueryClientProvider client={client}>
      <AccountContext.Provider
        value={{ id: evolutionId(9), username: "fixture", legacy: false }}
      >
        <MemoryRouter>
          <Evolution />
        </MemoryRouter>
      </AccountContext.Provider>
    </QueryClientProvider>,
  );
  return { ...result, client, overview };
}
function confirmedRun(metaEligible = true): EvolutionRun {
  return {
    ...testRun,
    status: "awaiting_review",
    phase: "review",
    confirmation: {
      revisionId: testCandidate.id,
      pairs: [],
      evaluation: testEvaluation,
    },
    metaEvaluation: {
      baselineMetaRevisionId: testRevision.id,
      candidateMetaRevisionId: testCandidate.id,
      baselineOffspringRevisionId: null,
      candidateOffspringRevisionId: null,
      pairs: [],
      evaluation: {
        ...testEvaluation,
        eligible: metaEligible,
        reasons: metaEligible ? [] : ["后代候选尚未验证"],
      },
    },
  };
}
async function acknowledgeDialog(name: string) {
  const dialog = await screen.findByRole("dialog", { name });
  const button = within(dialog).getByRole("button", { name });
  expect(button).toBeDisabled();
  fireEvent.click(within(dialog).getByRole("checkbox"));
  fireEvent.click(button);
}

describe("Evolution account workspace", () => {
  it("checks cloud execution without starting a research experiment or activating a revision", async () => {
    const diagnostics = vi
      .spyOn(evolutionApi, "diagnostics")
      .mockResolvedValue({
        checkedAt: new Date().toISOString(),
        durationMs: 123,
        modelRequests: 0,
        upstreamCommit: "59a68f672dfb92c74aeb7e61535d776fb36e172d",
        checks: { research: true, modification: true, inheritance: true },
      });
    const start = vi.spyOn(evolutionApi, "start");
    const activate = vi.spyOn(evolutionApi, "activate");
    mount();
    const check = await screen.findByRole("button", { name: "检查云端执行" });
    await waitFor(() => expect(check).toBeEnabled());
    fireEvent.click(check);
    expect(await screen.findByText("云端功能检查通过")).toBeInTheDocument();
    expect(diagnostics).toHaveBeenCalledOnce();
    expect(document.body).toHaveTextContent("模型调用 0 次");
    expect(start).not.toHaveBeenCalled();
    expect(activate).not.toHaveBeenCalled();
  });

  it("explains a sleeping cloud service and keeps plan creation disabled until it is ready", async () => {
    mount(evolutionFixture({ available: false, executionState: "starting" }));
    expect(
      await screen.findByRole("heading", { name: "正在启动云端自进化服务" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "检查云端执行" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "创建演化计划" })).toBeDisabled();
    expect(document.body).not.toHaveTextContent(/Docker|localhost|本机/);
  });

  it("keeps cloud execution failures in the workspace without local deployment links", async () => {
    const start = vi.spyOn(evolutionApi, "start");
    mount(
      evolutionFixture({
        available: false,
        message: "请启动 Docker 并构建 HyperAgents 镜像。",
      }),
    );
    await screen.findByRole("heading", { name: "自进化实验暂不可用" });
    expect(screen.getByRole("button", { name: "创建演化计划" })).toBeDisabled();
    expect(screen.getByRole("tab", { name: "版本与改动" })).toBeEnabled();
    expect(document.body).not.toHaveTextContent(
      /Docker|HyperAgents|本机工作区/,
    );
    expect(
      Array.from(document.querySelectorAll("a[href]")).some((link) =>
        /127\.0\.0\.1|localhost/.test(link.getAttribute("href") ?? ""),
      ),
    ).toBe(false);
    expect(start).not.toHaveBeenCalled();
  });

  it("creates a bounded plan only after explicit budget acknowledgement", async () => {
    const start = vi.spyOn(evolutionApi, "start").mockResolvedValue(testRun);
    mount(evolutionFixture({ runs: [] }));
    await screen.findByRole("tab", { name: "计划与评测" });
    fireEvent.click(
      await screen.findByRole("button", { name: "创建演化计划" }),
    );
    const dialog = screen.getByRole("dialog", { name: "创建有界演化计划" });
    fireEvent.change(
      within(dialog).getByRole("textbox", { name: "改进目标" }),
      { target: { value: "核查重复转载对共识样本的影响" } },
    );
    const submit = within(dialog).getByRole("button", {
      name: "创建并开始演化",
    });
    expect(within(dialog).getByLabelText("计划规模预估")).toHaveTextContent(
      "预计 96 次研究",
    );
    expect(within(dialog).getByLabelText("计划规模预估")).toHaveTextContent(
      "至少需要 192 次模型请求",
    );
    expect(submit).toBeDisabled();
    fireEvent.change(
      within(dialog).getByRole("spinbutton", { name: "模型请求上限" }),
      { target: { value: "80" } },
    );
    fireEvent.click(within(dialog).getByRole("checkbox"));
    fireEvent.click(submit);
    await waitFor(() =>
      expect(start).toHaveBeenCalledWith(
        expect.objectContaining({
          objective: "核查重复转载对共识样本的影响",
          mode: "recursive",
          budget: expect.objectContaining({
            maxModelRequests: 80,
            maxTokens: 2000000,
          }),
        }),
        expect.anything(),
      ),
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("shows provider failure without inventing an improvement result", async () => {
    mount(
      evolutionFixture({
        runs: [
          {
            ...testRun,
            status: "failed",
            error: "模型服务返回请求失败",
            candidates: [],
          },
        ],
      }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "模型服务返回请求失败",
    );
    expect(
      screen.queryByRole("button", { name: "恢复" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "审核并启用" }),
    ).not.toBeInTheDocument();
    expect(screen.getAllByText("尚无完整评测结果。")).toHaveLength(2);
  });

  it("pauses and resumes using persisted plan status", async () => {
    const paused = {
      ...testRun,
      status: "paused" as const,
      pauseReason: "用户已暂停计划",
    };
    const pause = vi.spyOn(evolutionApi, "pause").mockResolvedValue(paused);
    const resume = vi.spyOn(evolutionApi, "resume").mockResolvedValue(testRun);
    const { overview } = mount();
    await screen.findByRole("button", { name: "暂停" });
    overview.mockResolvedValue(evolutionFixture({ runs: [paused] }));
    fireEvent.click(screen.getByRole("button", { name: "暂停" }));
    expect(await screen.findByText("用户已暂停计划")).toBeInTheDocument();
    expect(pause).toHaveBeenCalledWith(testRun.id);
    overview.mockResolvedValue(evolutionFixture());
    fireEvent.click(screen.getByRole("button", { name: "恢复" }));
    await screen.findByRole("button", { name: "暂停" });
    expect(resume).toHaveBeenCalledWith(testRun.id);
  });

  it("retains a failed pause request as an error rather than changing status locally", async () => {
    vi.spyOn(evolutionApi, "pause").mockRejectedValue(
      new Error("暂停请求未被服务端接受"),
    );
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "暂停" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "暂停请求未被服务端接受",
    );
    expect(screen.getByRole("button", { name: "暂停" })).toBeEnabled();
    expect(
      screen.queryByRole("button", { name: "恢复" }),
    ).not.toBeInTheDocument();
  });

  it("requires separate confirmation before spending the remaining budget on held-out evaluation", async () => {
    const run = {
      ...testRun,
      status: "awaiting_review" as const,
      phase: "review" as const,
    };
    const confirm = vi.spyOn(evolutionApi, "confirm").mockResolvedValue(run);
    mount(evolutionFixture({ runs: [run] }));
    fireEvent.click(
      await screen.findByRole("button", { name: "执行独立确认评测" }),
    );
    expect(confirm).not.toHaveBeenCalled();
    await acknowledgeDialog("确认执行独立评测");
    await waitFor(() => expect(confirm).toHaveBeenCalledWith(run.id));
  });

  it("cannot approve a recursive candidate while the meta evaluation is unverified", async () => {
    const approve = vi.spyOn(evolutionApi, "approve");
    mount(evolutionFixture({ runs: [confirmedRun(false)] }));
    expect(
      await screen.findByRole("button", { name: "审核并启用" }),
    ).toBeDisabled();
    expect(screen.getByText("后代候选尚未验证")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "审核并启用" }));
    expect(approve).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("button", { name: "执行独立确认评测" }),
    ).not.toBeInTheDocument();
  });

  it("binds human approval to the verified run and exact candidate", async () => {
    const approve = vi
      .spyOn(evolutionApi, "approve")
      .mockResolvedValue(testCandidate);
    const activate = vi
      .spyOn(evolutionApi, "activate")
      .mockResolvedValue(testCandidate);
    mount(evolutionFixture({ runs: [confirmedRun()] }));
    fireEvent.click(await screen.findByRole("button", { name: "审核并启用" }));
    await acknowledgeDialog("确认审核并启用");
    await waitFor(() =>
      expect(approve).toHaveBeenCalledWith(testCandidate, testRun.id),
    );
    await waitFor(() => expect(activate).toHaveBeenCalledWith(testCandidate));
  });

  it("preserves approval and retries only activation after a partial failure", async () => {
    const approve = vi
      .spyOn(evolutionApi, "approve")
      .mockResolvedValue(testCandidate);
    const activate = vi
      .spyOn(evolutionApi, "activate")
      .mockRejectedValueOnce(new Error("启用暂时不可用"))
      .mockResolvedValueOnce(testCandidate);
    mount(evolutionFixture({ runs: [confirmedRun()] }));
    fireEvent.click(await screen.findByRole("button", { name: "审核并启用" }));
    await acknowledgeDialog("确认审核并启用");
    const retry = await screen.findByRole("dialog", { name: "确认启用版本" });
    expect(await within(retry).findByRole("alert")).toHaveTextContent(
      "审核已保存，但启用失败",
    );
    await acknowledgeDialog("确认启用版本");
    await waitFor(() => expect(activate).toHaveBeenCalledTimes(2));
    expect(approve).toHaveBeenCalledTimes(1);
  });

  it("requires confirmation before cancelling a plan", async () => {
    const cancel = vi
      .spyOn(evolutionApi, "cancel")
      .mockResolvedValue({ ...testRun, status: "cancelled" });
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "取消计划" }));
    expect(cancel).not.toHaveBeenCalled();
    await acknowledgeDialog("确认取消计划");
    await waitFor(() => expect(cancel).toHaveBeenCalledWith(testRun.id));
  });

  it("blocks activation for development-only and mismatched approvals", async () => {
    const tampered = {
      ...testCandidate,
      status: "approved" as const,
      approval: {
        approvedBy: evolutionId(9),
        approvedAt: testRun.createdAt,
        runId: testRun.id,
        contentHash: "f".repeat(64),
      },
    };
    const activate = vi.spyOn(evolutionApi, "activate");
    mount(evolutionFixture({ revisions: [testRevision, tampered] }));
    await userEvent.click(
      await screen.findByRole("tab", { name: "版本与改动" }),
    );
    expect(screen.getByRole("button", { name: "启用此版本" })).toBeDisabled();
    expect(activate).not.toHaveBeenCalled();
    expect(
      screen.getByText("完成独立评测和人工审核后才可启用。"),
    ).toBeInTheDocument();
  });

  it("keeps the confirmation open when the server rejects a stale approval", async () => {
    vi.spyOn(evolutionApi, "approve").mockRejectedValue(
      new Error("版本指纹已变化，请重新读取"),
    );
    mount(evolutionFixture({ runs: [confirmedRun()] }));
    fireEvent.click(await screen.findByRole("button", { name: "审核并启用" }));
    await acknowledgeDialog("确认审核并启用");
    const dialog = screen.getByRole("dialog", { name: "确认审核并启用" });
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "版本指纹已变化",
    );
  });

  it("shows recorded usage and supports deliberate rollback to the SDK baseline", async () => {
    const rollback = vi
      .spyOn(evolutionApi, "rollback")
      .mockResolvedValue(testRevision);
    mount(evolutionFixture({ activeRevisionId: testCandidate.id }));
    await userEvent.click(await screen.findByRole("tab", { name: "用量记录" }));
    expect(screen.getByText(/金额未计价/)).toBeInTheDocument();
    expect(screen.getByText(/1,200/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("tab", { name: "版本与改动" }));
    fireEvent.click(screen.getByRole("button", { name: "回退到此版本" }));
    await acknowledgeDialog("确认回退版本");
    await waitFor(() => expect(rollback).toHaveBeenCalledWith(testRevision));
  });

  it("does not display a previous account's cached records after identity changes", async () => {
    const first = evolutionFixture();
    first.revisions = first.revisions.map((revision) =>
      revision.id === testRevision.id
        ? { ...revision, name: "仅甲账户可见版本" }
        : revision,
    );
    vi.spyOn(evolutionApi, "overview")
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(
        evolutionFixture({
          revisions: [],
          runs: [],
          experiences: [],
          activeRevisionId: null,
        }),
      );
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const view = (id: string) => (
      <QueryClientProvider client={client}>
        <AccountContext.Provider value={{ id, username: id, legacy: false }}>
          <MemoryRouter>
            <Evolution />
          </MemoryRouter>
        </AccountContext.Provider>
      </QueryClientProvider>
    );
    const { rerender } = render(view(evolutionId(9)));
    await screen.findByRole("heading", { name: "仅甲账户可见版本" });
    rerender(view(evolutionId(10)));
    expect(screen.queryByText("仅甲账户可见版本")).not.toBeInTheDocument();
    await screen.findByText("尚无演化计划");
    expect(client.getQueryData(["evolution", evolutionId(10)])).toMatchObject({
      revisions: [],
      runs: [],
    });
  });

  it("supports keyboard navigation between record tabs", async () => {
    mount();
    const tab = await screen.findByRole("tab", { name: "计划与评测" });
    tab.focus();
    await userEvent.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { name: "版本与改动" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(
      await screen.findByRole("button", { name: "启用此版本" }),
    ).toBeDisabled();
  });

  it("keeps inaccessible backend state explicit and provides retry", async () => {
    const { overview, client } = mount();
    await screen.findByRole("tab", { name: "计划与评测" });
    overview.mockRejectedValue(new Error("服务暂时不可用"));
    await client.invalidateQueries({ queryKey: ["evolution"] });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "服务暂时不可用",
    );
    expect(screen.getByRole("button", { name: "创建演化计划" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "暂停" })).toBeDisabled();
  });
});
