import type { Assessment, ResearchBundle } from "@consensus/contracts";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ResearchArtifacts } from "./ResearchArtifacts";
import { RevisionsView } from "./ResearchViews";
import { source } from "./test/fixtures";

vi.mock("./ResearchNotebook", () => ({ ResearchNotebook: () => null }));

const explanation =
  "本任务未事先登记核查标准；以下结果为对已保存报告的独立检查，不能作为通过原研究标准的证明。";
const time = "2026-12-02T00:00:00.000Z";
const assessment: Assessment = {
  id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  taskId: source.taskId,
  revision: 2,
  createdAt: time,
  rubricVersion: "rsi-v1",
  kind: "independent",
  passed: false,
  provenance: {
    contextHash: "saved-context-hash",
    reviewerModel: "gpt-6-sol",
    reviewerThreadId: "isolated-thread",
    reviewerTurnId: "review-turn",
    isolated: true,
    mode: "retrospective",
  },
  dimensions: [
    "证据可追溯性",
    "共识样本完整性",
    "判断证据结构",
    "可证伪条件",
    "时间与指标口径",
    "报告引用结构",
  ].map((label, index) => ({
    key: `dimension-${index}`,
    label,
    score: 3,
    reason: `${label}存在可检查记录`,
  })),
  findings: [
    {
      code: "CRITERIA_NOT_REGISTERED",
      severity: "error",
      message: "采集资料前未登记评价标准",
      evidenceIds: [source.id],
    },
  ],
  criteria: [],
  suggestedActions: ["后续研究需要在采集资料前确认评价标准"],
};
const bundle: ResearchBundle = {
  task: {
    id: source.taskId,
    title: "原研究任务",
    question: "研究具身智能大脑",
    status: "completed_with_gaps",
    phase: "completed",
    language: "zh",
    asOf: time,
    createdAt: time,
    updatedAt: time,
    model: null,
    threadId: null,
    turnId: null,
    strategyVersion: "baseline",
    revision: 2,
    reportMarkdown: "# 研究报告\n\n已经保存的研究结论。",
    error: null,
  },
  evidence: [source],
  claims: [],
  consensus: [],
  hypotheses: [],
  assessments: [assessment],
  criteria: [],
};

function reviewed(
  mode: "standard" | "retrospective" | undefined,
  passed = true,
): Assessment {
  const provenance = assessment.provenance;
  if (!provenance) throw new Error("Review fixture is missing provenance");
  return {
    ...assessment,
    passed,
    provenance: { ...provenance, mode },
  };
}

describe("independent retrospective diagnostic", () => {
  it("preserves six scores, findings and evidence links with an explicit diagnostic explanation", async () => {
    const openEvidence = vi.fn();
    render(<RevisionsView bundle={bundle} openEvidence={openEvidence} />);
    expect(screen.getAllByText("独立诊断").length).toBeGreaterThan(0);
    expect(screen.getAllByText(explanation).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("meter")).toHaveLength(6);
    for (const dimension of assessment.dimensions) {
      expect(
        screen.getByRole("meter", { name: `${dimension.label}，3分，满分4分` }),
      ).toHaveAttribute("value", "3");
      expect(screen.getByText(dimension.reason)).toBeVisible();
    }
    expect(screen.getByText("18 / 24")).toBeInTheDocument();
    expect(screen.getByText("采集资料前未登记评价标准")).toBeVisible();
    expect(
      screen.getByText("后续研究需要在采集资料前确认评价标准"),
    ).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "证据 1" }));
    expect(openEvidence).toHaveBeenCalledExactlyOnceWith(source);
    await userEvent.click(screen.getByText("独立诊断来源"));
    expect(screen.getByText("gpt-6-sol")).toBeVisible();
  });

  it("does not display retrospective scores as proof of passing the research standard", () => {
    render(
      <RevisionsView
        bundle={{ ...bundle, assessments: [reviewed("retrospective")] }}
        openEvidence={vi.fn()}
      />,
    );
    expect(screen.queryByText("检查通过")).not.toBeInTheDocument();
    expect(screen.queryByText("通过", { exact: true })).not.toBeInTheDocument();
    expect(screen.getAllByText("诊断记录")).toHaveLength(2);
  });

  it.each(["standard", undefined] as const)(
    "preserves the original independent review presentation for mode %s",
    (mode) => {
      render(
        <RevisionsView
          bundle={{ ...bundle, assessments: [reviewed(mode)] }}
          openEvidence={vi.fn()}
        />,
      );
      expect(screen.getByText("检查通过")).toBeInTheDocument();
      expect(screen.getAllByText("独立评审").length).toBeGreaterThan(0);
      expect(screen.queryByText(explanation)).not.toBeInTheDocument();
      expect(screen.queryByText("独立诊断")).not.toBeInTheDocument();
    },
  );

  it("keeps an older diagnostic identified when the latest review follows the standard", () => {
    render(
      <RevisionsView
        bundle={{
          ...bundle,
          assessments: [
            assessment,
            { ...reviewed("standard"), id: "new-review", revision: 3 },
          ],
        }}
        openEvidence={vi.fn()}
      />,
    );
    expect(screen.getByText(explanation)).toBeInTheDocument();
    expect(screen.getByText("检查通过")).toBeInTheDocument();
    expect(screen.getByText("独立诊断")).toBeInTheDocument();
  });

  it("labels the overview diagnostic and opens the original review view", async () => {
    const open = vi.fn();
    render(
      <ResearchArtifacts
        target="overview"
        bundle={bundle}
        open={open}
        close={vi.fn()}
        openEvidence={vi.fn()}
        onSelection={vi.fn()}
      />,
    );
    const heading = screen.getByRole("heading", { name: "核查结果" });
    const card = heading.closest("article");
    if (!card) throw new Error("Review overview card missing");
    expect(within(card).getByText(explanation)).toBeVisible();
    expect(within(card).getByText(/18 \/ 24 分 · 独立诊断/)).toBeVisible();
    expect(within(card).queryByText("核查通过")).not.toBeInTheDocument();
    await userEvent.click(within(card).getByRole("button", { name: "查看" }));
    expect(open).toHaveBeenCalledExactlyOnceWith("revisions");
  });
});
