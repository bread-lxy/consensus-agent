import type {
  ConversationState,
  Evidence,
  MessagePriority,
  ResearchEvent,
  ResearchTask,
  WorkRun,
} from "@consensus/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  Clock3,
  LoaderCircle,
  MessageCircle,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { AgentActivityNetwork } from "./AgentActivityNetwork";
import { ApiError, api } from "./api";
import { ConfirmedResearchContext, PlanEditor } from "./CollaborationControls";
import { ErrorNotice, Loading, Markdown, TechnicalFailure } from "./components";
import {
  elapsedTime,
  isTechnicalFailure,
  runLabels,
  useDraftKey,
  useStoredDraft,
} from "./conversation";
import { ModelPicker } from "./ModelPicker";
import {
  busyStatuses,
  eventSummary,
  formatDate,
  messageOf,
  visibleStreamDrafts,
} from "./model";
import { autoModel, type ModelSelection } from "./modelTypes";
import { QuestionsPanel } from "./QuestionsPanel";
import {
  type ArtifactTarget,
  DeliveryLink,
  type SelectionRequest,
} from "./ResearchArtifacts";
import type { useResearchEvents } from "./useResearchEvents";

function OperationDisclosure({
  event,
  openEvent,
  runStatus,
}: {
  event: ResearchEvent;
  openEvent: (eventId: string) => void;
  runStatus?: WorkRun["status"];
}) {
  const status =
    runStatus === "interrupted" && event.data.status === "running"
      ? "interrupted"
      : String(event.data.status ?? "");
  const summary = eventSummary({
    ...event,
    data: { ...event.data, status },
  });
  return (
    <details className="operation-row timeline-operation">
      <summary>
        <span className={`operation-status operation-${status}`}>
          {status === "running" ? (
            <LoaderCircle size={13} className="spin" />
          ) : status === "failed" ? (
            "!"
          ) : (
            "✓"
          )}
        </span>
        <span className="operation-title">{summary.label}</span>
        <span className="operation-detail">{summary.detail}</span>
      </summary>
      <div className="operation-inspector">
        <dl>
          <div>
            <dt>时间</dt>
            <dd>{formatDate(event.timestamp, true)}</dd>
          </div>
          {typeof event.data.durationMs === "number" && (
            <div>
              <dt>耗时</dt>
              <dd>{event.data.durationMs} 毫秒</dd>
            </div>
          )}
          {typeof event.data.status === "string" && (
            <div>
              <dt>状态</dt>
              <dd>{event.data.status}</dd>
            </div>
          )}
          {typeof event.data.error === "string" && (
            <div>
              <dt>错误</dt>
              <dd>{event.data.error}</dd>
            </div>
          )}
          {typeof event.data.exitCode === "number" && (
            <div>
              <dt>退出码</dt>
              <dd>{event.data.exitCode}</dd>
            </div>
          )}
        </dl>
        <pre>{JSON.stringify(event.data, null, 2)}</pre>
        <button
          type="button"
          className="text-button"
          onClick={() => openEvent(event.id)}
        >
          查看完整事件
        </button>
      </div>
    </details>
  );
}

function WorkActivity({
  run,
  events,
  waitingForInput,
  openEvent = () => undefined,
}: {
  run: WorkRun;
  events: ResearchEvent[];
  waitingForInput: boolean;
  openEvent?: (eventId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (run.status !== "running") return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [run.status]);
  const active = run.status === "running";
  const confirmationReceived =
    run.status === "waiting_user" && !waitingForInput;
  const activeFallback: Record<WorkRun["kind"], string> = {
    clarification: "正在分析研究主题和已有要求",
    planning: "正在形成可确认的研究计划",
    research: "正在检索公开资料并整理证据",
    review: "正在核查报告、引用和待验证判断",
    reply: "正在处理你的补充信息",
  };
  const description = active
    ? run.activity && run.activity !== "正在准备回答"
      ? run.activity
      : activeFallback[run.kind]
    : confirmationReceived
      ? "已收到你的确认，助手会按确认内容继续。"
      : run.summary || run.activity || runLabels[run.kind];
  const technicalFailure =
    (run.status === "failed" || run.status === "interrupted") &&
    (Boolean(run.failure) || isTechnicalFailure(description));
  const progress = events.filter(
    (event) =>
      ["phase", "tool", "assessment", "report.updated", "runtime"].includes(
        event.type,
      ) &&
      event.timestamp >= run.startedAt &&
      (!run.endedAt || event.timestamp <= run.endedAt),
  );
  const operations = new Map<string, ResearchEvent>();
  for (const event of progress) {
    const operationId = String(
      event.data.operationId ?? event.data.itemId ?? event.id,
    );
    const previous = operations.get(operationId);
    operations.set(operationId, {
      ...(previous ?? event),
      id: event.id,
      timestamp: previous?.timestamp ?? event.timestamp,
      data: { ...(previous?.data ?? {}), ...event.data },
    });
  }
  const orderedOperations = [...operations.values()].sort((left, right) =>
    left.timestamp.localeCompare(right.timestamp),
  );
  const visibleOperations = expanded ? orderedOperations : [];
  const currentOperation = active
    ? [...orderedOperations]
        .reverse()
        .find((event) => event.data.status === "running")
    : undefined;
  return (
    <section
      className={`work-activity ${active ? "working" : ""}`}
      aria-label={runLabels[run.kind]}
    >
      <button
        type="button"
        className="work-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        {active ? (
          <LoaderCircle className="spin" size={15} />
        ) : (
          <Clock3 size={15} />
        )}
        <span>
          {active
            ? "工作中"
            : run.status === "waiting_user" && waitingForInput
              ? "等待你的确认"
              : run.status === "interrupted"
                ? "工作已中断"
                : run.status === "failed"
                  ? "本次工作未完成"
                  : "已完成工作"}{" "}
          ·{" "}
          {elapsedTime(
            run.startedAt,
            run.endedAt ?? (active ? null : run.updatedAt),
            now,
          )}
        </span>
        <ChevronDown size={14} className={expanded ? "expanded" : ""} />
      </button>
      {technicalFailure ? (
        <TechnicalFailure
          detail={
            run.failure ? JSON.stringify(run.failure, null, 2) : description
          }
        />
      ) : (
        <p className="work-current" role={active ? "status" : undefined}>
          {description}
        </p>
      )}
      {currentOperation && (
        <div className="work-current-operation" role="status">
          <LoaderCircle size={14} className="spin" />
          <span>
            {eventSummary(currentOperation).detail ||
              eventSummary(currentOperation).label}
          </span>
        </div>
      )}
      {active && (
        <p className="work-freshness">
          最近更新 {formatDate(run.updatedAt, true)}
          {now - Date.parse(run.updatedAt) > 90_000
            ? " · 正在等待执行结果"
            : ""}
        </p>
      )}
      {visibleOperations.length > 0 && (
        <div className="work-details">
          <div className="operation-list">
            {visibleOperations.map((event) => (
              <OperationDisclosure
                key={event.id}
                event={event}
                runStatus={run.status}
                openEvent={openEvent}
              />
            ))}
          </div>
        </div>
      )}
      {!expanded && orderedOperations.length > 0 && (
        <button
          className="text-button operation-more"
          type="button"
          onClick={() => setExpanded(true)}
        >
          查看全部执行记录（{orderedOperations.length} 项）
        </button>
      )}
      {expanded && orderedOperations.length === 0 && (
        <p className="muted">
          已开始{runLabels[run.kind]}，后续进展将在这里更新。
        </p>
      )}
    </section>
  );
}

export function ResearchProcess({
  task,
  evidence,
  openEvidence,
  stream,
  conversation,
  pending,
  error,
  retry,
  openArtifact,
  selectionRequest,
  clearSelection,
  startFollowUp,
  openEvent = () => undefined,
}: {
  task: ResearchTask;
  evidence: Evidence[];
  openEvidence: (item: Evidence) => void;
  stream: ReturnType<typeof useResearchEvents>;
  conversation?: ConversationState;
  pending: boolean;
  error?: unknown;
  retry: () => void;
  openArtifact: (target: ArtifactTarget) => void;
  selectionRequest: SelectionRequest | null;
  clearSelection: () => void;
  startFollowUp: (question?: string) => void;
  openEvent?: (eventId: string) => void;
}) {
  const draftKey = useDraftKey();
  const client = useQueryClient();
  const [message, setMessage] = useStoredDraft(
    draftKey(task.id, "composer"),
    "",
  );
  const [priority, setPriority] = useState<MessagePriority>("immediate");
  const [model, setModel] = useState<ModelSelection>(
    () => task.modelSelection ?? autoModel,
  );
  const [dismissed, setDismissed] = useStoredDraft<string[]>(
    draftKey(task.id, "dismissed-questions"),
    [],
  );
  const [questionId, setQuestionId] = useState<string | null>(null);
  const [showNew, setShowNew] = useState(false);
  const [selection, setSelection] = useStoredDraft<SelectionRequest | null>(
    draftKey(task.id, "selection"),
    null,
  );
  const scroller = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const follow = useRef(true);
  const [attempt, setAttempt] = useStoredDraft<{
    signature: string;
    id: string;
  } | null>(draftKey(task.id, "send-attempt"), null);
  const lastRequest = useRef(attempt);
  const refresh = () => {
    void client.invalidateQueries({ queryKey: ["conversation", task.id] });
    void client.invalidateQueries({ queryKey: ["research", task.id] });
  };
  const send = useMutation({
    mutationFn: (value: {
      id: string;
      message: string;
      priority: MessagePriority;
      selection?: SelectionRequest["selection"];
      model?: ModelSelection;
    }) => api.sendMessage(task.id, value),
    onSuccess: ({ message: accepted }, sent) => {
      client.setQueryData<ConversationState>(
        ["conversation", task.id],
        (current) =>
          current
            ? {
                ...current,
                messages: [
                  ...current.messages.filter((item) => item.id !== accepted.id),
                  accepted,
                ],
              }
            : current,
      );
      setMessage((current) => (current.trim() === sent.message ? "" : current));
      setSelection(null);
      lastRequest.current = null;
      setAttempt(null);
      refresh();
    },
  });
  const queue = useMutation({
    mutationFn: ({
      id,
      action,
    }: {
      id: string;
      action: "immediate" | "withdrawn";
    }) =>
      api.updateMessage(
        task.id,
        id,
        action === "withdrawn" ? { status: action } : { priority: action },
      ),
    onSettled: refresh,
  });
  const submit = () => {
    if (!message.trim() || send.isPending) return;
    const payload = {
      message: message.trim(),
      priority,
      model,
      ...(selection ? { selection: selection.selection } : {}),
    };
    const signature = JSON.stringify(payload);
    if (lastRequest.current?.signature !== signature) {
      lastRequest.current = { signature, id: crypto.randomUUID() };
      setAttempt(lastRequest.current);
    }
    send.mutate({ ...payload, id: lastRequest.current.id });
  };
  const pendingQuestion = conversation?.questions.find(
    (item) =>
      item.id === conversation.pendingQuestionId && item.status === "pending",
  );
  const plan = conversation?.plans.find(
    (item) => item.id === conversation.latestPlanId && item.status === "draft",
  );
  useEffect(() => {
    if (pendingQuestion && !dismissed.includes(pendingQuestion.id))
      setQuestionId(pendingQuestion.id);
  }, [pendingQuestion, dismissed]);
  useEffect(() => {
    if (!selectionRequest) return;
    setSelection(selectionRequest);
    setMessage(selectionRequest.instruction);
    input.current?.focus();
    clearSelection();
  }, [selectionRequest, setMessage, setSelection, clearSelection]);
  const messages = conversation?.messages ?? [];
  const liveDrafts = visibleStreamDrafts(stream.drafts, messages);
  const draftText = liveDrafts.map(([, draft]) => draft.text).join("\n\n");
  const activityVersion = `${conversation?.messages.length}:${conversation?.runs.map((run) => `${run.id}:${run.updatedAt}`).join()}:${conversation?.questions.map((question) => question.answeredAt).join()}:${conversation?.plans.map((approved) => approved.approvedAt).join()}:${draftText}:${send.isPending}:${pendingQuestion?.id}:${plan?.version}`;
  useEffect(() => {
    if (!activityVersion || !scroller.current) return;
    if (follow.current)
      scroller.current.scrollTop = scroller.current.scrollHeight;
    else setShowNew(true);
  }, [activityVersion]);
  const closeQuestion = () => {
    if (questionId)
      setDismissed((current) => [...new Set([...current, questionId])]);
    setQuestionId(null);
    input.current?.focus({ preventScroll: true });
  };
  const runs = conversation?.runs ?? [];
  const entries: Array<
    | {
        at: string;
        id: string;
        kind: "message";
        message: (typeof messages)[number];
      }
    | { at: string; id: string; kind: "run"; run: WorkRun }
    | {
        at: string;
        id: string;
        kind: "context";
        context:
          | NonNullable<ConversationState["questions"]>[number]
          | NonNullable<ConversationState["plans"]>[number];
      }
    | {
        at: string;
        id: string;
        kind: "draft";
        draft: (typeof liveDrafts)[number][1];
      }
    | { at: string; id: string; kind: "operation"; event: ResearchEvent }
  > = [
    ...messages
      .filter((item) => item.status !== "withdrawn")
      .map((message) => ({
        at: message.createdAt,
        id:
          message.role === "assistant" && message.itemId
            ? `stream:${message.itemId}`
            : message.id,
        kind: "message" as const,
        message,
      })),
    ...runs.map((run) => ({
      at: run.startedAt,
      id: run.id,
      kind: "run" as const,
      run,
    })),
    ...(conversation?.questions ?? []).flatMap((question) =>
      question.status === "answered" && question.answeredAt
        ? [
            {
              at: question.answeredAt,
              id: question.id,
              kind: "context" as const,
              context: question,
            },
          ]
        : [],
    ),
    ...(conversation?.plans ?? []).flatMap((approved) =>
      approved.approvedAt
        ? [
            {
              at: approved.approvedAt,
              id: `${approved.id}:${approved.version}`,
              kind: "context" as const,
              context: approved,
            },
          ]
        : [],
    ),
    ...liveDrafts.map(([key, draft]) => ({
      at: draft.createdAt,
      id: `stream:${key}`,
      kind: "draft" as const,
      draft,
    })),
    ...runs.flatMap((run) => {
      if (run.status !== "running") return [];
      const operations = new Map<string, ResearchEvent>();
      for (const event of stream.events) {
        if (
          ![
            "phase",
            "tool",
            "assessment",
            "report.updated",
            "runtime",
          ].includes(event.type) ||
          String(event.data.runId ?? "") !== run.id ||
          event.timestamp < run.startedAt
        )
          continue;
        const operationId = String(
          event.data.operationId ?? event.data.itemId ?? event.id,
        );
        const previous = operations.get(operationId);
        operations.set(operationId, {
          ...(previous ?? event),
          id: event.id,
          timestamp: event.timestamp,
          data: { ...(previous?.data ?? {}), ...event.data },
        });
      }
      return [...operations.values()]
        .sort((left, right) => left.timestamp.localeCompare(right.timestamp))
        .slice(-5)
        .map((event) => ({
          at: event.timestamp,
          id: `${run.id}:operation:${event.id}`,
          kind: "operation" as const,
          event,
        }));
    }),
  ].sort((a, b) => a.at.localeCompare(b.at));
  const queued = messages.filter(
    (item) => item.role === "user" && item.status === "queued",
  );
  const activeRun = runs.find(
    (run) => run.id === conversation?.activeRunId && run.status === "running",
  );
  // Message receipt survives failed runs. Only current execution or a new send
  // should prevent choosing another model to recover the original task.
  const executionActive =
    busyStatuses.has(task.status) ||
    runs.some((run) => run.status === "running");
  const awaitingReply = send.isPending || executionActive;
  const latestDelivery = conversation?.deliveries.at(-1);
  return (
    <section
      className="conversation-panel collaborative-conversation"
      aria-label="研究对话"
    >
      {!pending && !error && (
        <AgentActivityNetwork
          task={task}
          events={stream.events}
          runs={runs}
          stage={conversation?.stage ?? "clarification"}
          onOpenEvent={openEvent}
        />
      )}
      <div
        className="conversation-scroll"
        ref={scroller}
        onScroll={() => {
          const el = scroller.current;
          if (el) {
            follow.current =
              el.scrollHeight - el.scrollTop - el.clientHeight < 100;
            if (follow.current) setShowNew(false);
          }
        }}
      >
        {pending ? (
          <Loading label="正在读取对话…" />
        ) : error ? (
          <ErrorNotice message={messageOf(error)} retry={retry} />
        ) : null}
        {!pending &&
          !error &&
          entries.length === 0 &&
          liveDrafts.length === 0 && (
            <div className="conversation-empty">
              <span className="eyebrow">开始协作研究</span>
              <h2>研究问题已收到</h2>
              <p>
                助手将先询问影响研究方向的关键问题，然后提供可编辑的计划。你确认计划后，研究开始。
              </p>
            </div>
          )}
        {conversation?.mode === "legacy" && (
          <p className="legacy-notice">
            历史研究记录。已有报告和资料保存在“查看成果”中；你可以继续提出问题。
          </p>
        )}
        {entries.map((entry) =>
          entry.kind === "run" ? (
            <WorkActivity
              key={entry.id}
              run={entry.run}
              events={stream.events}
              openEvent={openEvent}
              waitingForInput={
                pendingQuestion?.runId === entry.run.id ||
                plan?.runId === entry.run.id
              }
            />
          ) : entry.kind === "context" ? (
            <ConfirmedResearchContext key={entry.id} context={entry.context} />
          ) : entry.kind === "draft" ? (
            <article
              className="chat-message chat-assistant streaming-message"
              key={entry.id}
            >
              <header>
                <span className="message-author">研究助手</span>
                {!entry.draft.finalized && (
                  <span className="streaming-label">
                    <LoaderCircle className="spin" size={12} />
                    正在回复
                  </span>
                )}
              </header>
              <Markdown
                text={entry.draft.text}
                evidence={evidence}
                onEvidence={openEvidence}
                onArtifact={(artifactId) =>
                  openArtifact(`delivery:${artifactId}`)
                }
              />
            </article>
          ) : entry.kind === "operation" ? (
            <OperationDisclosure
              key={entry.id}
              event={entry.event}
              openEvent={openEvent}
            />
          ) : (
            entry.message && (
              <article
                className={`chat-message chat-${entry.message.role}`}
                key={entry.id}
              >
                <header>
                  <span className="message-author">
                    {entry.message.role === "user" ? "你" : "研究助手"}
                  </span>
                  <time dateTime={entry.at}>{formatDate(entry.at, true)}</time>
                  {entry.message.role === "user" && (
                    <span className="message-state">
                      {!executionActive &&
                      ["received", "processing"].includes(entry.message.status)
                        ? "待继续处理"
                        : {
                            received: "已收到，准备处理",
                            queued: "已加入待办",
                            processing: "正在处理",
                            handled: "已处理",
                            withdrawn: "已撤回",
                          }[entry.message.status]}
                    </span>
                  )}
                </header>
                {entry.message.selection && (
                  <blockquote className="message-selection">
                    版本 {entry.message.selection.version} ·{" "}
                    {entry.message.selection.text}
                  </blockquote>
                )}
                <Markdown
                  text={entry.message.content}
                  evidence={evidence}
                  onEvidence={openEvidence}
                  onArtifact={(id) => openArtifact(`delivery:${id}`)}
                />
                {entry.message.artifactIds
                  .map((id) =>
                    conversation?.deliveries.find((item) => item.id === id),
                  )
                  .filter((item) => item !== undefined)
                  .map((delivery) => (
                    <DeliveryLink
                      key={delivery.id}
                      delivery={delivery}
                      open={openArtifact}
                    />
                  ))}
              </article>
            )
          ),
        )}
        {send.isPending && (
          <article className="chat-message chat-user optimistic-message">
            <header>
              <span className="message-author">你</span>
              <span className="streaming-label">
                <LoaderCircle size={12} className="spin" />
                正在发送
              </span>
            </header>
            <p>{send.variables.message}</p>
          </article>
        )}
        {!activeRun &&
          !draftText &&
          !pendingQuestion &&
          !plan &&
          (awaitingReply || busyStatuses.has(task.status)) && (
            <div className="received-status" role="status">
              <LoaderCircle size={15} className="spin" />
              <span>
                {send.isPending
                  ? "正在发送你的消息…"
                  : "已收到，助手正在准备下一步。"}
              </span>
            </div>
          )}
        {pendingQuestion && questionId !== pendingQuestion.id && (
          <section className="question-prompt">
            <MessageCircle size={19} />
            <div>
              <h3>{pendingQuestion.title}</h3>
              <p>{pendingQuestion.reason}</p>
              <button
                type="button"
                className="button button-primary"
                onClick={() => setQuestionId(pendingQuestion.id)}
              >
                回答问题并继续
              </button>
            </div>
          </section>
        )}
        {plan && !pendingQuestion && (
          <PlanEditor
            key={plan.id}
            plan={plan}
            requestRevision={() => {
              setMessage("请修改研究计划。我的要求：");
              input.current?.focus();
            }}
          />
        )}
        {latestDelivery &&
          !messages.some((item) =>
            item.artifactIds.includes(latestDelivery.id),
          ) && (
            <div className="latest-delivery">
              <h3>最新研究成果</h3>
              <p>{latestDelivery.summary}</p>
              <DeliveryLink delivery={latestDelivery} open={openArtifact} />
            </div>
          )}
        {task.reportMarkdown && conversation?.mode === "legacy" && (
          <button
            className="button button-quiet"
            type="button"
            onClick={() => openArtifact("report")}
          >
            阅读已有报告
          </button>
        )}
      </div>
      {showNew && (
        <button
          type="button"
          className="new-message-button"
          onClick={() => {
            follow.current = true;
            if (scroller.current)
              scroller.current.scrollTop = scroller.current.scrollHeight;
            setShowNew(false);
          }}
        >
          <ArrowDown size={13} />
          查看最新进展
        </button>
      )}
      <div className="composer-wrap">
        {questionId && pendingQuestion?.id === questionId && (
          <QuestionsPanel
            key={questionId}
            question={pendingQuestion}
            close={closeQuestion}
          />
        )}
        {queued.length > 0 && (
          <details className="message-queue">
            <summary>待处理补充 · {queued.length} 条</summary>
            {queued.map((item) => (
              <div key={item.id}>
                <p>{item.content}</p>
                <button
                  type="button"
                  disabled={queue.isPending}
                  onClick={() =>
                    queue.mutate({ id: item.id, action: "immediate" })
                  }
                >
                  立即处理
                </button>
                <button
                  type="button"
                  disabled={queue.isPending}
                  onClick={() =>
                    queue.mutate({ id: item.id, action: "withdrawn" })
                  }
                >
                  撤回
                </button>
              </div>
            ))}
          </details>
        )}
        {(send.isError || queue.isError) && (
          <>
            <ErrorNotice message={messageOf(send.error ?? queue.error)} />
            {send.error instanceof ApiError && send.error.status === 409 && (
              <button
                className="text-button"
                type="button"
                onClick={() => startFollowUp(message)}
              >
                根据这项范围创建关联研究
              </button>
            )}
          </>
        )}
        {selection && (
          <div className="composer-selection">
            <div>
              <strong>
                {selection.title} · 版本 {selection.selection.version}
              </strong>
              <p>{selection.selection.text}</p>
            </div>
            <button
              type="button"
              className="icon-button"
              aria-label="移除选中引用"
              onClick={() => setSelection(null)}
            >
              <X size={14} />
            </button>
          </div>
        )}
        <form
          className="composer"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <label className="sr-only" htmlFor="research-message">
            补充研究问题
          </label>
          <textarea
            id="research-message"
            ref={input}
            rows={questionId && pendingQuestion?.id === questionId ? 1 : 3}
            value={message}
            onChange={(event) => setMessage(event.target.value)}
            maxLength={12000}
            placeholder={
              plan
                ? "可以告诉助手如何修改计划…"
                : "补充信息、调整方向，或讨论某个研究判断…"
            }
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                (event.metaKey || event.ctrlKey) &&
                !event.nativeEvent.isComposing
              ) {
                event.preventDefault();
                submit();
              }
            }}
          />
          <footer>
            <ModelPicker
              value={model}
              binding={task.modelBinding}
              onChange={setModel}
              compact
              label="对话模型"
              disabled={awaitingReply}
            />
            <label className="message-priority">
              <span className="sr-only">消息处理方式</span>
              <select
                aria-label="消息处理方式"
                value={priority}
                onChange={(event) =>
                  setPriority(event.target.value as MessagePriority)
                }
              >
                <option value="immediate">优先处理</option>
                <option value="queued">加入待办</option>
              </select>
            </label>
            <span className="composer-shortcut">Ctrl / ⌘ + Enter</span>
            <button
              className="send-button"
              type="submit"
              disabled={!message.trim() || send.isPending}
              aria-label={send.isPending ? "正在发送" : "发送消息"}
            >
              {send.isPending ? (
                <LoaderCircle size={17} className="spin" />
              ) : (
                <ArrowUp size={18} />
              )}
            </button>
          </footer>
        </form>
        <div className="composer-status">
          <span>
            {priority === "immediate"
              ? "发送后优先处理你的补充。"
              : "完成当前工作后处理，可随时撤回。"}
          </span>
          <span
            className={`connection-state ${stream.connection === "connected" ? "connected" : ""}`}
          >
            <span />
            {stream.connection === "connected"
              ? "实时更新"
              : stream.connection === "reconnecting"
                ? "连接中断，正在恢复"
                : "正在连接"}
          </span>
        </div>
      </div>
    </section>
  );
}
