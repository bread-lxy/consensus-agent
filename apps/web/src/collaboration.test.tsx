// @vitest-environment jsdom
import "./test/setup";
import type {
  ConversationMessage,
  ConversationState,
  ResearchBundle,
  ResearchDelivery,
  ResearchPlan,
  ResearchTask,
  UserQuestions,
} from "@consensus/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "./api";
import { PlanEditor } from "./CollaborationControls";
import { Markdown, TechnicalFailure } from "./components";
import { selectEndpoint } from "./connection";
import { draftKey, useStoredDraft } from "./conversation";
import { emptyStream, eventsWithOperations, reduceStream } from "./model";
import { QuestionsPanel } from "./QuestionsPanel";
import { ResearchArtifacts } from "./ResearchArtifacts";
import { ResearchProcess } from "./ResearchProcess";
import { event, source } from "./test/fixtures";

const time = "2026-11-28T00:00:00.000Z";
const task: ResearchTask = {
  id: source.taskId,
  title: "电池需求研究",
  question: "研究电池需求增长与销量的关系",
  status: "running",
  phase: "planning",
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
  error: null,
};
const state: ConversationState = {
  mode: "interactive",
  stage: "research",
  messages: [],
  runs: [],
  questions: [],
  plans: [],
  deliveries: [],
  activeRunId: null,
  pendingQuestionId: null,
  latestPlanId: null,
};
const plan: ResearchPlan = {
  id: "33333333-3333-4333-8333-333333333333",
  taskId: task.id,
  runId: null,
  version: 1,
  status: "draft",
  title: "电池需求计划",
  objective: "检查需求增长",
  scope: "全球市场",
  steps: [{ id: "collect", title: "收集数据", description: "读取公开报告" }],
  deliverables: ["研究报告"],
  constraints: [],
  createdAt: time,
  approvedAt: null,
  editedBy: "agent",
};
const questions: UserQuestions = {
  id: "44444444-4444-4444-8444-444444444444",
  taskId: task.id,
  runId: null,
  title: "明确研究范围",
  reason: "不同市场的需求口径不同。",
  status: "pending",
  questions: [
    {
      id: "region",
      prompt: "关注哪个市场？",
      options: [
        { label: "中国市场", description: "关注国内数据" },
        { label: "全球市场", description: "比较各地区" },
      ],
    },
  ],
  answers: {},
  createdAt: time,
  answeredAt: null,
  submissionId: null,
};
const delivery: ResearchDelivery = {
  id: "55555555-5555-4555-8555-555555555555",
  taskId: task.id,
  runId: null,
  kind: "report",
  title: "需求研究报告",
  summary: "需求口径存在差异",
  version: 1,
  contentMarkdown: "电池需求与销量存在差异。",
  evidenceIds: [],
  createdAt: time,
  taskRevision: 3,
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
function mount(content: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(content, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>
        <MemoryRouter>{children}</MemoryRouter>
      </QueryClientProvider>
    ),
  });
}
function message(
  status: ConversationMessage["status"] = "queued",
): ConversationMessage {
  return {
    id: "66666666-6666-4666-8666-666666666666",
    taskId: task.id,
    role: "user",
    content: "请重点查看欧洲市场",
    phase: "delivery",
    priority: "queued",
    status,
    runId: null,
    createdAt: time,
    updatedAt: time,
    artifactIds: [],
  };
}
const processProps = {
  task,
  evidence: [],
  openEvidence: vi.fn(),
  stream: { events: [], drafts: {}, connection: "connected" as const },
  conversation: state,
  pending: false,
  retry: vi.fn(),
  openArtifact: vi.fn(),
  selectionRequest: null,
  clearSelection: vi.fn(),
  startFollowUp: vi.fn(),
};
function Draft({ taskId }: { taskId: string }) {
  const [value, setValue] = useStoredDraft(draftKey(taskId, "test"), "");
  return (
    <input
      aria-label="草稿"
      value={value}
      onChange={(event) => setValue(event.target.value)}
    />
  );
}
beforeEach(() => localStorage.clear());
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("collaborative research controls", () => {
  it("waits for clarification before offering approval of an older draft", async () => {
    mount(
      <ResearchProcess
        {...processProps}
        conversation={{
          ...state,
          stage: "awaiting_answers",
          questions: [questions],
          pendingQuestionId: questions.id,
          plans: [plan],
          latestPlanId: plan.id,
        }}
      />,
    );
    expect(
      await screen.findByRole("region", { name: "明确研究范围" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "确认计划并开始" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: "电池需求计划" }),
    ).not.toBeInTheDocument();
  });

  it("retains submitted requirements and approved plans in chronological read-only records", async () => {
    const runId = "77777777-7777-4777-8777-777777777777";
    const answered = {
      ...questions,
      runId,
      status: "answered" as const,
      answeredAt: "2026-11-28T00:01:00.000Z",
      answers: { region: "全球市场，重点比较欧洲" },
    };
    const approved = {
      ...plan,
      runId,
      status: "approved" as const,
      approvedAt: "2026-11-28T00:02:00.000Z",
    };
    mount(
      <ResearchProcess
        {...processProps}
        conversation={{
          ...state,
          questions: [answered],
          plans: [approved],
          latestPlanId: approved.id,
          runs: [
            {
              id: runId,
              taskId: task.id,
              kind: "planning",
              status: "waiting_user",
              messageIds: [],
              startedAt: time,
              endedAt: time,
              updatedAt: time,
              activity: "等待你确认后继续",
              summary: "",
            },
          ],
        }}
      />,
    );
    const requirement = screen.getByText("已确认的需求");
    const approvedPlan = screen.getByText("已批准的研究计划 · 版本 1");
    expect(
      requirement.compareDocumentPosition(approvedPlan) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /已完成工作/ }),
    ).toBeInTheDocument();
    expect(screen.queryByText("等待你确认后继续")).not.toBeInTheDocument();
    await userEvent.click(requirement);
    expect(screen.getByText("全球市场，重点比较欧洲")).toBeVisible();
    await userEvent.click(approvedPlan);
    expect(screen.getByText(plan.objective)).toBeVisible();
    expect(screen.getByText(plan.steps[0]?.description ?? "")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "确认计划并开始" }),
    ).not.toBeInTheDocument();
  });

  it("keeps every research commentary visible while folding only the execution details", async () => {
    const run = {
      id: "77777777-7777-4777-8777-777777777777",
      taskId: task.id,
      kind: "research" as const,
      status: "running" as const,
      messageIds: [],
      startedAt: time,
      endedAt: null,
      updatedAt: time,
      activity: "正在检查行业资料",
      summary: "",
    };
    const commentary = {
      ...message("handled"),
      role: "assistant" as const,
      phase: "commentary" as const,
      runId: run.id,
      content: "已发现两项资料的统计口径不同，接下来核对它们覆盖的地区。",
    };
    const view = mount(
      <ResearchProcess
        {...processProps}
        conversation={{
          ...state,
          activeRunId: run.id,
          runs: [run],
          messages: [commentary],
        }}
      />,
    );
    expect(screen.getByText(commentary.content)).toBeVisible();
    expect(screen.getByRole("button", { name: /工作中/ })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    view.rerender(
      <ResearchProcess
        {...processProps}
        conversation={{
          ...state,
          runs: [{ ...run, status: "completed", endedAt: time }],
          messages: [commentary],
        }}
      />,
    );
    expect(screen.getByText(commentary.content)).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: /已完成工作/ }));
    expect(screen.getByText(commentary.content)).toBeVisible();
  });
  it("retains an expanded operation in place when it completes and text keeps streaming", () => {
    const run = {
      id: "77777777-7777-4777-8777-777777777777",
      taskId: task.id,
      kind: "research" as const,
      status: "running" as const,
      messageIds: [],
      startedAt: time,
      endedAt: null,
      updatedAt: time,
      activity: "正在读取并保存公开资料",
      summary: "",
    };
    const started = {
      ...event("1", "tool", {
        runId: run.id,
        operationId: "fetch-1",
        name: "mcpToolCall",
        tool: "source_fetch",
        status: "running",
      }),
      timestamp: time,
    };
    let stream = reduceStream(emptyStream(), started);
    const props = {
      ...processProps,
      conversation: { ...state, runs: [run], activeRunId: run.id },
    };
    const view = mount(
      <ResearchProcess
        {...props}
        stream={{
          ...processProps.stream,
          events: eventsWithOperations(stream),
        }}
      />,
    );
    const row = view.container.querySelector<HTMLDetailsElement>(
      ".timeline-operation",
    )!;
    row.open = true;
    expect(row).toHaveAttribute("open");
    stream = reduceStream(stream, {
      ...event("2", "tool", { ...started.data, status: "completed" }),
      timestamp: "2026-11-28T00:01:00.000Z",
    });
    for (let index = 3; index < 405; index++)
      stream = reduceStream(
        stream,
        event(String(index), "agent.delta", { itemId: "answer", text: "内容" }),
      );
    view.rerender(
      <ResearchProcess
        {...props}
        stream={{
          ...processProps.stream,
          events: eventsWithOperations(stream),
        }}
      />,
    );
    expect(view.container.querySelector(".timeline-operation")).toBe(row);
    expect(row).toHaveAttribute("open");
    expect(row.querySelector(".operation-running")).toBeNull();
    expect(
      screen.getByRole("button", { name: "查看全部执行记录（1 项）" }),
    ).toBeVisible();
    expect(view.container.querySelector(".work-current")).toHaveTextContent(
      "已完成，等待助手继续回复",
    );
    expect(view.container.querySelector(".work-current-operation")).toBeNull();
  });

  it.each(["completed", "interrupted"] as const)(
    "does not keep unfinished operations spinning after a run is %s",
    async (status) => {
      const run = {
        id: "77777777-7777-4777-8777-777777777777",
        taskId: task.id,
        kind: "research" as const,
        status,
        messageIds: [],
        startedAt: time,
        endedAt: time,
        updatedAt: time,
        activity: "读取资料",
        summary: "这轮工作已结束",
      };
      const view = mount(
        <ResearchProcess
          {...processProps}
          task={{
            ...task,
            status: status === "completed" ? "completed" : "interrupted",
          }}
          conversation={{ ...state, runs: [run] }}
          stream={{
            ...processProps.stream,
            events: [
              {
                ...event("1", "tool", {
                  runId: run.id,
                  operationId: "missing-finish",
                  tool: "source_fetch",
                  status: "running",
                }),
                timestamp: time,
              },
            ],
          }}
        />,
      );
      await userEvent.click(
        screen.getByRole("button", {
          name: status === "completed" ? /已完成工作/ : /工作已中断/,
        }),
      );
      expect(view.container.querySelector(".operation-running")).toBeNull();
      expect(
        view.container.querySelector(".timeline-operation .spin"),
      ).toBeNull();
      expect(
        view.container.querySelector(".timeline-operation"),
      ).toHaveTextContent(
        status === "completed" ? "操作结束记录缺失" : "已中断",
      );
    },
  );

  it("shows technical failure details while preserving the continue action", async () => {
    const retry = vi.fn();
    const detail =
      "Runtime Error: thread 55555555-5555-4555-8555-555555555555 timed out";
    mount(<TechnicalFailure detail={detail} retry={retry} />);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "本轮工作未完成：Runtime Error: thread",
    );
    expect(screen.getByRole("alert")).toHaveTextContent(detail);
    expect(screen.getByText(detail)).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "继续研究" }));
    expect(retry).toHaveBeenCalledOnce();
  });

  it("does not replace a normal research gap description with a system error message", () => {
    const gap = "尚未找到口径一致的独立数据，需要保留需求增长判断的不确定性。";
    mount(
      <ResearchProcess
        {...processProps}
        task={{ ...task, status: "failed" }}
        conversation={{
          ...state,
          runs: [
            {
              id: "77777777-7777-4777-8777-777777777777",
              taskId: task.id,
              kind: "research",
              status: "failed",
              messageIds: [],
              startedAt: time,
              endedAt: time,
              updatedAt: time,
              activity: "检查数据",
              summary: gap,
            },
          ],
        }}
      />,
    );
    expect(screen.getByText(gap)).toBeVisible();
    expect(screen.queryByText("错误详情")).not.toBeInTheDocument();
  });
  it("keeps an unanswered question available after closing its inline panel and refreshing", async () => {
    const props = {
      ...processProps,
      conversation: {
        ...state,
        stage: "awaiting_answers" as const,
        questions: [questions],
        pendingQuestionId: questions.id,
      },
    };
    const first = mount(<ResearchProcess {...props} />);
    expect(
      await screen.findByRole("region", { name: questions.title }),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "稍后回答" }));
    expect(
      screen.queryByRole("region", { name: questions.title }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "回答问题并继续" }),
    ).toBeInTheDocument();
    first.unmount();
    mount(<ResearchProcess {...props} />);
    expect(
      screen.queryByRole("region", { name: questions.title }),
    ).not.toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("button", { name: "回答问题并继续" }),
    );
    expect(
      screen.getByRole("region", { name: questions.title }),
    ).toBeInTheDocument();
  });
  it("retains a free-text answer after closing and submits the saved answer with an idempotency key", async () => {
    const answer = vi.spyOn(api, "answerQuestions").mockResolvedValue({
      question: { ...questions, status: "answered" },
      accepted: true,
    });
    const first = mount(
      <QuestionsPanel question={questions} close={vi.fn()} />,
    );
    await userEvent.type(
      screen.getByLabelText("你的回答或补充"),
      "全球市场，重点比较欧洲",
    );
    first.unmount();
    mount(<QuestionsPanel question={questions} close={vi.fn()} />);
    expect(screen.getByLabelText("你的回答或补充")).toHaveValue(
      "全球市场，重点比较欧洲",
    );
    await userEvent.click(screen.getByRole("button", { name: "提交回答" }));
    await waitFor(() =>
      expect(answer).toHaveBeenCalledWith(task.id, questions.id, {
        submissionId: expect.any(String),
        answers: { region: "全球市场，重点比较欧洲" },
      }),
    );
  });

  it("advances one question at a time and submits only explicit choices", async () => {
    const answer = vi.spyOn(api, "answerQuestions").mockResolvedValue({
      question: { ...questions, status: "answered" },
      accepted: true,
    });
    const group = {
      ...questions,
      questions: [
        ...questions.questions,
        {
          id: "metric",
          header: "统计口径",
          prompt: "按什么口径比较？",
          options: [
            { label: "装机量（推荐）", description: "按实际使用统计" },
            { label: "出货量", description: "" },
          ],
        },
      ],
    };
    mount(<QuestionsPanel question={group} close={vi.fn()} />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByText("按什么口径比较？")).not.toBeInTheDocument();
    expect(answer).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: /全球市场/ }));
    expect(screen.getByText("2 / 2")).toBeVisible();
    expect(answer).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "上一项问题" }));
    expect(screen.getByRole("button", { name: /全球市场/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await userEvent.click(screen.getByRole("button", { name: "下一项问题" }));
    await userEvent.click(screen.getByRole("button", { name: /出货量/ }));
    await waitFor(() => expect(answer).toHaveBeenCalledOnce());
    expect(answer).toHaveBeenCalledWith(task.id, questions.id, {
      submissionId: expect.any(String),
      answers: { region: "全球市场", metric: "出货量" },
    });
  });

  it("keeps shortcuts local and does not submit during IME composition", async () => {
    const answer = vi.spyOn(api, "answerQuestions").mockResolvedValue({
      question: { ...questions, status: "answered" },
      accepted: true,
    });
    mount(
      <>
        <textarea aria-label="外部输入框" />
        <QuestionsPanel question={questions} close={vi.fn()} />
      </>,
    );
    await userEvent.type(screen.getByLabelText("外部输入框"), "1{enter}");
    const input = screen.getByLabelText("你的回答或补充");
    await userEvent.type(input, "中国市场");
    fireEvent.keyDown(input, { key: "Enter", isComposing: true, keyCode: 229 });
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(answer).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(answer).toHaveBeenCalledOnce());
  });

  it("preserves answers and submission identity when retrying a failed request", async () => {
    const close = vi.fn();
    const answer = vi
      .spyOn(api, "answerQuestions")
      .mockRejectedValueOnce(new Error("连接暂时中断"))
      .mockResolvedValueOnce({
        question: { ...questions, status: "answered" },
        accepted: true,
      });
    mount(<QuestionsPanel question={questions} close={close} />);
    fireEvent.keyDown(screen.getByRole("region", { name: questions.title }), {
      key: "2",
    });
    expect(await screen.findByText("连接暂时中断")).toBeVisible();
    expect(close).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "提交回答" }));
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(answer.mock.calls[1]).toEqual(answer.mock.calls[0]);
  });

  it("saves edited plan content before approving the returned version", async () => {
    const saved = {
      ...plan,
      version: 2,
      objective: "验证储能需求",
      editedBy: "user" as const,
    };
    const save = vi.spyOn(api, "savePlan").mockResolvedValue({ plan: saved });
    const approve = vi.spyOn(api, "approvePlan").mockResolvedValue({
      plan: { ...saved, status: "approved" },
      accepted: true,
    });
    mount(<PlanEditor plan={plan} requestRevision={vi.fn()} />);
    await userEvent.click(screen.getByText("编辑计划 · 版本 1"));
    await userEvent.clear(screen.getByLabelText("研究目标"));
    await userEvent.type(screen.getByLabelText("研究目标"), "验证储能需求");
    await userEvent.click(
      screen.getByRole("button", { name: "确认计划并开始" }),
    );
    await waitFor(() =>
      expect(approve).toHaveBeenCalledWith(task.id, plan.id, 2),
    );
    expect(save).toHaveBeenCalledWith(
      task.id,
      plan.id,
      1,
      expect.objectContaining({ objective: "验证储能需求" }),
    );
    expect(save.mock.invocationCallOrder[0]).toBeLessThan(
      approve.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it("preserves an edited draft and refuses to approve after the server plan changes", async () => {
    const view = mount(<PlanEditor plan={plan} requestRevision={vi.fn()} />);
    await userEvent.click(screen.getByText("编辑计划 · 版本 1"));
    await userEvent.type(screen.getByLabelText("研究目标"), "并检查欧洲");
    view.rerender(
      <PlanEditor
        plan={{ ...plan, version: 2, objective: "新目标" }}
        requestRevision={vi.fn()}
      />,
    );
    expect(screen.getByLabelText("研究目标")).toHaveValue(
      "检查需求增长并检查欧洲",
    );
    expect(
      screen.getByRole("button", { name: "确认计划并开始" }),
    ).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "读取最新计划" }));
    expect(screen.getByLabelText("研究目标")).toHaveValue("新目标");
  });

  it("shows the outgoing message immediately while the server has not replied", async () => {
    vi.spyOn(api, "sendMessage").mockImplementation(
      () => new Promise(() => {}),
    );
    mount(<ResearchProcess {...processProps} />);
    await userEvent.type(
      screen.getByLabelText("补充研究问题"),
      "请核查欧洲数据",
    );
    await userEvent.click(screen.getByRole("button", { name: "发送消息" }));
    expect(
      screen.getByText("正在发送", { selector: "span" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("请核查欧洲数据", { selector: "p" }),
    ).toBeInTheDocument();
    expect(api.sendMessage).toHaveBeenCalledWith(
      task.id,
      expect.objectContaining({
        priority: "immediate",
        message: "请核查欧洲数据",
      }),
    );
  });

  it.each([
    "failed",
    "cancelled",
    "interrupted",
    "waiting_provider",
    "completed",
    "completed_with_gaps",
  ] as const)(
    "lets an inactive %s task recover despite a historically received message",
    (status) => {
      mount(
        <ResearchProcess
          {...processProps}
          task={{ ...task, status }}
          conversation={{ ...state, messages: [message("received")] }}
        />,
      );
      expect(screen.getByRole("button", { name: "对话模型" })).toBeEnabled();
      expect(
        screen.queryByText("已收到，助手正在准备下一步。"),
      ).not.toBeInTheDocument();
      expect(screen.queryByText("已收到，准备处理")).not.toBeInTheDocument();
      expect(screen.getByText("待继续处理")).toBeInTheDocument();
    },
  );

  it("selects Codex and sends a recovery message to the original failed task", async () => {
    vi.spyOn(api, "models").mockResolvedValue({
      models: [
        {
          providerId: "codex:desktop",
          providerName: "当前电脑 · Codex CLI",
          modelId: "gpt-6-sol",
          displayName: "gpt-6-sol",
          source: "builtin",
          status: "available",
          selectable: true,
          capabilities: {
            streaming: true,
            toolCalling: true,
            longContext: true,
            vision: false,
            reasoning: true,
          },
          verifiedAt: time,
        },
      ],
    });
    const send = vi
      .spyOn(api, "sendMessage")
      .mockImplementation(() => new Promise(() => undefined));
    mount(
      <ResearchProcess
        {...processProps}
        task={{ ...task, status: "failed" }}
        conversation={{ ...state, messages: [message("received")] }}
      />,
    );
    const picker = screen.getByRole("button", { name: "对话模型" });
    picker.focus();
    fireEvent.keyDown(picker, { key: "ArrowDown" });
    await userEvent.click(
      await screen.findByRole("menuitemradio", { name: /gpt-6-sol 当前电脑/ }),
    );
    await userEvent.type(
      screen.getByLabelText("补充研究问题"),
      "使用当前 Codex 继续原研究",
    );
    await userEvent.click(screen.getByRole("button", { name: "发送消息" }));
    expect(send).toHaveBeenCalledWith(
      task.id,
      expect.objectContaining({
        message: "使用当前 Codex 继续原研究",
        model: {
          mode: "explicit",
          source: "builtin",
          providerId: "codex:desktop",
          modelId: "gpt-6-sol",
        },
      }),
    );
    expect(screen.getByRole("button", { name: "对话模型" })).toBeDisabled();
  });

  it.each(["queued", "running"] as const)(
    "keeps model changes disabled while the task is %s, even after a message was handled",
    (status) => {
      mount(
        <ResearchProcess
          {...processProps}
          task={{ ...task, status }}
          conversation={{ ...state, messages: [message("handled")] }}
        />,
      );
      expect(screen.getByRole("button", { name: "对话模型" })).toBeDisabled();
    },
  );

  it("keeps an active run protected during a transient terminal task snapshot", () => {
    const runId = "77777777-7777-4777-8777-777777777777";
    mount(
      <ResearchProcess
        {...processProps}
        task={{ ...task, status: "failed" }}
        conversation={{
          ...state,
          activeRunId: runId,
          runs: [
            {
              id: runId,
              taskId: task.id,
              kind: "research",
              status: "running",
              messageIds: [],
              startedAt: time,
              endedAt: null,
              updatedAt: time,
              activity: "继续研究",
              summary: "",
            },
          ],
        }}
      />,
    );
    expect(screen.getByRole("button", { name: "对话模型" })).toBeDisabled();
  });

  it("withdraws or promotes queued messages through their persisted identity", async () => {
    const queued = message();
    const update = vi
      .spyOn(api, "updateMessage")
      .mockResolvedValue({ message: { ...queued, status: "withdrawn" } });
    mount(
      <ResearchProcess
        {...processProps}
        conversation={{ ...state, messages: [queued] }}
      />,
    );
    await userEvent.click(screen.getByText("待处理补充 · 1 条"));
    await userEvent.click(screen.getByRole("button", { name: "撤回" }));
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith(task.id, queued.id, {
        status: "withdrawn",
      }),
    );
    await userEvent.click(screen.getByRole("button", { name: "立即处理" }));
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith(task.id, queued.id, {
        priority: "immediate",
      }),
    );
  });

  it("keeps the reading position when a new message arrives", () => {
    const view = mount(
      <ResearchProcess
        {...processProps}
        conversation={{ ...state, messages: [message("handled")] }}
      />,
    );
    const scroll = view.container.querySelector(
      ".conversation-scroll",
    ) as HTMLDivElement;
    Object.defineProperties(scroll, {
      scrollHeight: { configurable: true, value: 1500 },
      clientHeight: { configurable: true, value: 400 },
    });
    scroll.scrollTop = 30;
    fireEvent.scroll(scroll);
    view.rerender(
      <ResearchProcess
        {...processProps}
        conversation={{
          ...state,
          messages: [
            message("handled"),
            { ...message("handled"), id: "new", content: "已完成核查" },
          ],
        }}
      />,
    );
    expect(scroll.scrollTop).toBe(30);
    expect(
      screen.getByRole("button", { name: "查看最新进展" }),
    ).toBeInTheDocument();
  });
});

describe("artifact versions and local drafts", () => {
  it("uses a valid API path when generating same-origin draft keys through the real connection module", () => {
    vi.stubEnv("VITE_DEPLOYMENT", "local");
    expect(draftKey("task-one", "composer")).toBe(
      "consensus:account:v1:/api/:anonymous:conversation:task-one:composer",
    );
    expect(draftKey("task-two", "composer")).not.toBe(
      draftKey("task-one", "composer"),
    );
  });

  it("separates drafts belonging to different accounts in the same service", () => {
    expect(draftKey("same-task", "composer", "account-one")).not.toBe(
      draftKey("same-task", "composer", "account-two"),
    );
  });
  it("isolates Pages drafts by the selected service through the real connection module", () => {
    vi.stubEnv("VITE_DEPLOYMENT", "pages");
    vi.stubEnv("BASE_URL", "/consensus-agent-web/");
    selectEndpoint("http://127.0.0.1:4311");
    const first = draftKey("same-task", "composer");
    expect(first).toContain("http://127.0.0.1:4311/api/");
    selectEndpoint("https://another-workspace.example");
    expect(draftKey("same-task", "composer")).not.toBe(first);
    expect(draftKey("same-task", "composer")).toContain(
      "https://another-workspace.example/api/",
    );
  });
  it("opens artifact links without changing the HashRouter location", async () => {
    const open = vi.fn();
    mount(
      <Markdown
        text={`[阅读报告](#/research/${task.id}?artifact=${delivery.id})`}
        onArtifact={open}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "阅读报告" }));
    expect(open).toHaveBeenCalledWith(delivery.id);
    expect(
      screen.queryByRole("link", { name: "阅读报告" }),
    ).not.toBeInTheDocument();
  });
  it("selects the exact current report snapshot and clears selection when changing artifact", async () => {
    const select = vi.fn();
    const props = {
      bundle: {
        ...bundle,
        task: { ...task, reportMarkdown: delivery.contentMarkdown },
      },
      conversation: {
        ...state,
        deliveries: [
          delivery,
          {
            ...delivery,
            id: "77777777-7777-4777-8777-777777777777",
            version: 2,
            contentMarkdown: "另一份报告。",
          },
        ],
      },
      open: vi.fn(),
      close: vi.fn(),
      openEvidence: vi.fn(),
      onSelection: select,
    };
    const view = mount(<ResearchArtifacts {...props} target="report" />);
    const paragraph = screen.getByText(delivery.contentMarkdown);
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    act(() => {
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
    });
    await userEvent.click(screen.getByRole("button", { name: "核查" }));
    expect(select).toHaveBeenCalledWith(
      expect.objectContaining({
        selection: {
          artifactId: delivery.id,
          version: 1,
          text: delivery.contentMarkdown,
        },
      }),
    );
    act(() => {
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
    });
    view.rerender(
      <ResearchArtifacts
        {...props}
        target="delivery:77777777-7777-4777-8777-777777777777"
      />,
    );
    expect(
      screen.queryByRole("region", { name: "选中文字操作" }),
    ).not.toBeInTheDocument();
  });
  it("presents research outputs as a readable overview with traceable sections", () => {
    const claimId = "88888888-8888-4888-8888-888888888888";
    const consensusId = "99999999-9999-4999-8999-999999999999";
    const hypothesisId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const assessmentId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const richBundle: ResearchBundle = {
      ...bundle,
      task: {
        ...task,
        reportMarkdown: "# 结论\n\n销量增长不能直接代表电池需求同步增长。",
      },
      evidence: [source],
      claims: [
        {
          id: claimId,
          taskId: task.id,
          actor: "测试发布者",
          statement: "销量与电池需求的变化存在时间差。",
          subject: "需求判断",
          stance: "supports",
          evidenceIds: [source.id],
          quote: source.excerpt,
          period: "2026",
          metric: null,
          value: null,
          unit: null,
          createdAt: time,
        },
      ],
      consensus: [
        {
          id: consensusId,
          taskId: task.id,
          asOf: time,
          createdAt: time,
          question: task.question,
          samplingRules: "公开资料与独立来源",
          evidenceIds: [source.id],
          claimIds: [claimId],
          summary: "公开资料普遍关注销量，需求口径仍有分歧。",
          limitations: [],
          positions: [
            {
              subject: "需求判断",
              label: "销量是重要参考",
              stance: "supports",
              actors: ["测试发布者"],
              claimIds: [claimId],
            },
          ],
        },
      ],
      hypotheses: [
        {
          id: hypothesisId,
          taskId: task.id,
          consensusId,
          title: "需求增长可能滞后于销量",
          statement: "电池需求的增长会滞后于销量增长。",
          divergence: "区别于销量与需求同步增长的主流假设。",
          mechanism: "车型结构变化带来单车容量差异。",
          evidenceIds: [source.id],
          counterEvidenceIds: [],
          counterEvidenceSearch: "尚未发现直接反证。",
          falsifier: "连续两个季度单车容量与销量同步。",
          resolutionDate: "2027-01-01T00:00:00.000Z",
          prediction: "需求增速将低于销量增速。",
          probability: null,
          status: "pending",
          outcome: null,
          createdAt: time,
          updatedAt: time,
        },
      ],
      assessments: [
        {
          id: assessmentId,
          taskId: task.id,
          revision: 1,
          createdAt: time,
          rubricVersion: "test-rubric",
          kind: "programmatic",
          passed: true,
          dimensions: [
            {
              key: "evidence",
              label: "证据完整性",
              score: 3,
              reason: "测试用核查结果",
            },
          ],
          findings: [],
          criteria: [],
          suggestedActions: [],
        },
      ],
    };
    mount(
      <ResearchArtifacts
        target="overview"
        bundle={richBundle}
        conversation={{ ...state, deliveries: [delivery] }}
        open={vi.fn()}
        close={vi.fn()}
        openEvidence={vi.fn()}
        onSelection={vi.fn()}
      />,
    );
    expect(
      screen.getByRole("button", { name: "研究总览" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "当前结论" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "证据与来源" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "主要观点与分歧" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "待验证判断" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "核查结果" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "最新产物" }),
    ).toBeInTheDocument();
    expect(screen.getByText("需求研究报告")).toBeInTheDocument();
    expect(
      screen.getByText(/销量增长不能直接代表电池需求同步增长/),
    ).toBeInTheDocument();
  });

  it("reads a different task draft without writing the previous task's content into it", async () => {
    localStorage.setItem(
      draftKey("second", "test"),
      JSON.stringify("另一项研究"),
    );
    const view = mount(<Draft taskId="first" />);
    await userEvent.type(screen.getByLabelText("草稿"), "第一项研究");
    view.rerender(<Draft taskId="second" />);
    expect(screen.getByLabelText("草稿")).toHaveValue("另一项研究");
    expect(
      JSON.parse(localStorage.getItem(draftKey("second", "test")) ?? "null"),
    ).toBe("另一项研究");
    view.rerender(<Draft taskId="first" />);
    expect(screen.getByLabelText("草稿")).toHaveValue("第一项研究");
  });
});
