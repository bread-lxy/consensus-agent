// @vitest-environment jsdom
// Synthetic component fixtures verify presentation; they are not research findings.
import "./test/setup";
import type {
  Claim,
  ConsensusSnapshot,
  ResearchBundle,
} from "@consensus/contracts";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ConsensusView } from "./ConsensusView";
import { source } from "./test/fixtures";

const subjects = [
  "动力电池需求增速超过汽车销量增速",
  "乘用车市场销量会下降",
] as const;
const actor = "同一研究机构";
function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("missing test fixture");
  return value;
}
function fixture(): ResearchBundle {
  const timestamp = "2026-11-27T00:00:00.000Z";
  const claims: Claim[] = [
    {
      id: "33333333-3333-4333-8333-333333333333",
      actor,
      subject: subjects[0],
      statement: "电池需求增长可能快于汽车销量。",
      stance: "supports" as const,
    },
    {
      id: "44444444-4444-4444-8444-444444444444",
      actor: "第二研究机构",
      subject: subjects[0],
      statement: "单车容量变化仍需验证。",
      stance: "uncertain" as const,
    },
    {
      id: "55555555-5555-4555-8555-555555555555",
      actor,
      subject: subjects[1],
      statement: "乘用车销量仍将增长。",
      stance: "opposes" as const,
    },
  ].map((claim) => ({
    ...claim,
    taskId: source.taskId,
    evidenceIds: [source.id],
    quote: claim.statement,
    period: null,
    metric: null,
    value: null,
    unit: null,
    createdAt: timestamp,
  }));
  const snapshot: ConsensusSnapshot = {
    id: "66666666-6666-4666-8666-666666666666",
    taskId: source.taskId,
    asOf: timestamp,
    createdAt: timestamp,
    question: "需求增长与市场销量变化",
    samplingRules: "仅用于组件测试的公开观点样本。",
    evidenceIds: [source.id],
    claimIds: claims.map((claim) => claim.id),
    summary: "各命题分别统计已记录的公开观点。",
    limitations: [],
    positions: [
      {
        subject: subjects[0],
        label: "支持电池需求增速判断",
        stance: "supports",
        actors: [actor],
        claimIds: [required(claims[0]).id],
      },
      {
        subject: subjects[0],
        label: "容量变化仍待确认",
        stance: "uncertain",
        actors: ["第二研究机构"],
        claimIds: [required(claims[1]).id],
      },
      {
        subject: subjects[1],
        label: "反对销量下降判断",
        stance: "opposes",
        actors: [actor],
        claimIds: [required(claims[2]).id],
      },
    ],
  };
  return {
    task: {
      id: source.taskId,
      title: "测试研究",
      question: snapshot.question,
      status: "running",
      phase: "consensus",
      language: "zh",
      asOf: timestamp,
      createdAt: timestamp,
      updatedAt: timestamp,
      model: null,
      threadId: null,
      turnId: null,
      strategyVersion: "test",
      revision: 1,
      reportMarkdown: "",
      error: null,
    },
    claims,
    evidence: [source],
    consensus: [snapshot],
    hypotheses: [],
    assessments: [],
    criteria: [],
  };
}

describe("proposition-specific consensus", () => {
  it("keeps one institution's different positions on two subjects separate and uses each subject's denominator", () => {
    const bundle = fixture();
    render(<ConsensusView bundle={bundle} openEvidence={vi.fn()} />);
    const first = within(screen.getByRole("region", { name: subjects[0] }));
    const second = within(screen.getByRole("region", { name: subjects[1] }));
    expect(first.getByText("独立主体：2 个")).toBeInTheDocument();
    expect(second.getByText("独立主体：1 个")).toBeInTheDocument();
    const firstDistribution = within(
      first.getByRole("list", { name: "本命题立场分布" }),
    ).getAllByRole("listitem");
    expect(firstDistribution[0]).toHaveTextContent("支持1 个（50%）");
    expect(firstDistribution[1]).toHaveTextContent("反对0 个（0%）");
    expect(firstDistribution[2]).toHaveTextContent("未确定1 个（50%）");
    const secondDistribution = within(
      second.getByRole("list", { name: "本命题立场分布" }),
    ).getAllByRole("listitem");
    expect(secondDistribution[0]).toHaveTextContent("支持0 个（0%）");
    expect(secondDistribution[1]).toHaveTextContent("反对1 个（100%）");
    expect(secondDistribution[2]).toHaveTextContent("未确定0 个（0%）");
    expect(first.getByText(actor, { exact: true })).toBeInTheDocument();
    expect(second.getByText(actor, { exact: true })).toBeInTheDocument();
    expect(
      screen.queryByText(/同一主体在本命题的多个立场中重复出现/),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText("历史记录未按命题分别统计"),
    ).not.toBeInTheDocument();
    expect(
      screen.getAllByRole("list", { name: "本命题立场分布" }),
    ).toHaveLength(2);
  });

  it("labels legacy statistics, preserves original positions and exposes the original claim subjects without rewriting the snapshot", async () => {
    const bundle = fixture();
    const snapshot = required(bundle.consensus[0]);
    snapshot.summary = "历史汇总：支持 50%，反对 50%。";
    snapshot.positions = [
      {
        label: "不确定或同一主体立场冲突",
        stance: "uncertain",
        actors: [actor, "第二研究机构"],
        claimIds: bundle.claims.map((claim) => claim.id),
      },
    ];
    const before = structuredClone(bundle);
    render(<ConsensusView bundle={bundle} openEvidence={vi.fn()} />);
    expect(screen.getByText("历史记录未按命题分别统计")).toBeVisible();
    expect(
      screen.queryByRole("list", { name: "本命题立场分布" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/独立主体：/)).not.toBeInTheDocument();
    const original = within(
      screen.getByRole("region", { name: "未分命题的原始条目" }),
    );
    expect(
      original.getByRole("heading", { name: "不确定或同一主体立场冲突" }),
    ).toBeVisible();
    expect(screen.getByText(snapshot.summary)).not.toBeVisible();
    await userEvent.click(
      screen.getByText("历史快照原文", { selector: "summary" }),
    );
    expect(screen.getByText(snapshot.summary)).toBeVisible();
    for (const claim of [
      required(bundle.claims[0]),
      required(bundle.claims[2]),
    ]) {
      const summary = original.getByText(`${claim.actor}：${claim.statement}`, {
        selector: "summary",
      });
      await userEvent.click(summary);
      const detail = summary.closest("details");
      if (!detail) throw new Error("missing claim details");
      expect(within(detail).getByText(claim.subject)).toBeVisible();
    }
    expect(bundle).toEqual(before);
  });

  it("keeps unlabeled historical positions outside the denominator of a labeled subject", () => {
    const bundle = fixture();
    required(bundle.consensus[0]).positions = [
      required(required(bundle.consensus[0]).positions[2]),
      {
        label: "历史原始支持条目",
        stance: "supports",
        actors: [actor, "第三研究机构"],
        claimIds: [required(bundle.claims[0]).id],
      },
    ];
    render(<ConsensusView bundle={bundle} openEvidence={vi.fn()} />);
    const group = within(screen.getByRole("region", { name: subjects[1] }));
    expect(group.getByText("独立主体：1 个")).toBeInTheDocument();
    expect(group.getByText("1 个（100%）")).toBeInTheDocument();
    expect(screen.getByText("历史记录未按命题分别统计")).toBeVisible();
    expect(
      within(
        screen.getByRole("region", { name: "未分命题的原始条目" }),
      ).getByText("历史原始支持条目"),
    ).toBeVisible();
    expect(
      screen.getAllByRole("list", { name: "本命题立场分布" }),
    ).toHaveLength(1);
  });
});
