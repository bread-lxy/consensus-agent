import type {
  ConversationState,
  ResearchBundle,
  ResearchTask,
  WorkRun,
} from "@consensus/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ResearchDetail } from "./ResearchDetail";

vi.mock("./useResearchEvents", () => ({
  useResearchEvents: () => ({
    events: [],
    drafts: {},
    connection: "connected",
  }),
}));

const time = "2026-12-02T00:00:00.000Z";
const task: ResearchTask = {
  id: "22222222-2222-4222-8222-222222222222",
  title: "原研究任务",
  question: "研究具身智能大脑",
  status: "failed",
  phase: "sampling",
  language: "zh",
  asOf: time,
  createdAt: time,
  updatedAt: time,
  model: null,
  threadId: null,
  turnId: null,
  strategyVersion: "baseline",
  revision: 1,
  reportMarkdown: "",
  error: "Upstream pool unavailable",
};
const failedRun: WorkRun = {
  id: "33333333-3333-4333-8333-333333333333",
  taskId: task.id,
  kind: "research",
  status: "failed",
  messageIds: [],
  startedAt: time,
  endedAt: time,
  updatedAt: time,
  activity: "检索公开资料",
  summary: "上游接口不可用",
  failure: {
    code: "UPSTREAM_ERROR",
    phase: "检索与研究",
    message: "Upstream pool unavailable",
    retryable: true,
    occurredAt: time,
  },
};
const state: ConversationState = {
  mode: "interactive",
  stage: "research",
  messages: [],
  runs: [failedRun],
  questions: [],
  plans: [],
  deliveries: [],
  activeRunId: null,
  pendingQuestionId: null,
  latestPlanId: null,
};
const bundle: ResearchBundle = {
  task,
  evidence: [],
  claims: [],
  consensus: [],
  hypotheses: [],
  assessments: [],
  criteria: [],
};

function mount(research = task, conversation = state) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(["research", task.id], { ...bundle, task: research });
  client.setQueryData(["conversation", task.id], conversation);
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/research/${task.id}`]}>
        <Routes>
          <Route path="/research/:id" element={<ResearchDetail />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  const toolbar = view.container.querySelector(".detail-header");
  if (!toolbar) throw new Error("Research toolbar was not rendered");
  return { ...view, client, toolbar: toolbar as HTMLElement };
}

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});
afterEach(() => vi.restoreAllMocks());

describe("ResearchDetail current failure", () => {
  it("removes the previous API failure after resuming while preserving its historical run", async () => {
    const { client, toolbar } = mount();
    expect(within(toolbar).getByRole("alert")).toHaveTextContent(
      "Upstream pool unavailable",
    );
    const currentRun: WorkRun = {
      ...failedRun,
      id: "44444444-4444-4444-8444-444444444444",
      status: "running",
      startedAt: "2026-12-02T01:00:00.000Z",
      endedAt: null,
      activity: "Codex 正在查证公开资料",
      summary: "",
      failure: null,
    };
    await act(async () => {
      client.setQueryData(["research", task.id], {
        ...bundle,
        task: { ...task, status: "running" },
      });
      client.setQueryData(["conversation", task.id], {
        ...state,
        runs: [failedRun, currentRun],
        activeRunId: currentRun.id,
      });
    });
    await waitFor(() =>
      expect(within(toolbar).queryByRole("alert")).not.toBeInTheDocument(),
    );
    expect(
      screen.getByRole("button", { name: "停止研究" }),
    ).toBeInTheDocument();
    // The old failure remains accessible in the conversation, not the current toolbar.
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Upstream pool unavailable",
    );
    expect(
      client.getQueryData<ConversationState>(["conversation", task.id])?.runs[0]
        ?.failure?.code,
    ).toBe("UPSTREAM_ERROR");
  });

  it.each([
    "running",
    "queued",
    "completed",
    "completed_with_gaps",
    "waiting_user",
  ] as const)(
    "does not show a historical failure as the current %s task failure",
    (status) => {
      const { toolbar } = mount({ ...task, status });
      expect(within(toolbar).queryByRole("alert")).not.toBeInTheDocument();
    },
  );

  it("displays the most recent failure without assuming server array order", () => {
    const latest: WorkRun = {
      ...failedRun,
      id: "44444444-4444-4444-8444-444444444444",
      startedAt: "2026-12-02T01:00:00.000Z",
      failure: {
        code: "CONNECTION_CLOSED",
        phase: "研究执行",
        message: "Codex connection closed",
        retryable: true,
        occurredAt: "2026-12-02T01:00:00.000Z",
      },
    };
    const { toolbar } = mount(task, { ...state, runs: [latest, failedRun] });
    expect(within(toolbar).getByRole("alert")).toHaveTextContent(
      "Codex connection closed",
    );
    expect(
      within(toolbar).queryByText("Upstream pool unavailable"),
    ).not.toBeInTheDocument();
  });

  it("does not display a failed task snapshot while a resumed run is already active", () => {
    const { toolbar } = mount(task, {
      ...state,
      runs: [
        failedRun,
        { ...failedRun, id: "new-run", status: "running", failure: null },
      ],
    });
    expect(within(toolbar).queryByRole("alert")).not.toBeInTheDocument();
  });
});
