import type {
  ConversationMessage,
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
import { ApiError, api } from "./api";
import {
  ConfirmedResearchContext,
  PlanEditor,
  QuestionsDialog,
} from "./CollaborationControls";
import { ErrorNotice, Loading, Markdown, TechnicalFailure } from "./components";
import {
  elapsedTime,
  isTechnicalFailure,
  runLabels,
  useDraftKey,
  useStoredDraft,
} from "./conversation";
import {
  busyStatuses,
  eventSummary,
  formatDate,
  messageOf,
  visibleStreamDrafts,
} from "./model";
import {
  type ArtifactTarget,
  DeliveryLink,
  type SelectionRequest,
} from "./ResearchArtifacts";
import type { useResearchEvents } from "./useResearchEvents";

function WorkActivity({
  run,
  messages,
  events,
  evidence,
  openEvidence,
  waitingForInput,
}: {
  run: WorkRun;
  messages: ConversationMessage[];
  events: ResearchEvent[];
  evidence: Evidence[];
  openEvidence: (item: Evidence) => void;
  waitingForInput: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const [now, setNow] = useState(Date.now);
  const [expandedCommentId, setExpandedCommentId] = useState<string | null>(
    null,
  );
  useEffect(() => {
    if (run.status !== "running") return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [run.status]);
  const active = run.status === "running";
  const confirmationReceived =
    run.status === "waiting_user" && !waitingForInput;
  const latestComment = messages.at(-1);
  const description = active
    ? run.activity || runLabels[run.kind]
    : confirmationReceived
      ? "已收到你的确认，助手会按确认内容继续。"
      : run.summary || run.activity || runLabels[run.kind];
  const technicalFailure =
    (run.status === "failed" || run.status === "interrupted") &&
    isTechnicalFailure(description);
  const progress = events.filter(
    (event) =>
      ["phase", "tool", "assessment", "report.updated"].includes(event.type) &&
      event.timestamp >= run.startedAt &&
      (!run.endedAt || event.timestamp <= run.endedAt),
  );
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
        <TechnicalFailure detail={description} />
      ) : (
        <p className="work-current" role={active ? "status" : undefined}>
          {description}
        </p>
      )}
      {active && !expanded && latestComment && (
        <div className="work-latest-comment">
          <div
            className={
              latestComment.content.length > 1600 &&
              expandedCommentId !== latestComment.id
                ? "work-comment-preview"
                : ""
            }
          >
            <Markdown
              text={latestComment.content}
              evidence={evidence}
              onEvidence={openEvidence}
            />
          </div>
          {latestComment.content.length > 1600 && (
            <button
              className="text-button"
              type="button"
              aria-expanded={expandedCommentId === latestComment.id}
              onClick={() =>
                setExpandedCommentId(
                  expandedCommentId === latestComment.id
                    ? null
                    : latestComment.id,
                )
              }
            >
              {expandedCommentId === latestComment.id
                ? "收起完整进展"
                : "展开完整进展"}
            </button>
          )}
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
      {expanded && (
        <div className="work-details">
          {messages.map((message) => (
            <div className="work-comment" key={message.id}>
              <time dateTime={message.createdAt}>
                {formatDate(message.createdAt, true)}
              </time>
              <Markdown
                text={message.content}
                evidence={evidence}
                onEvidence={openEvidence}
              />
            </div>
          ))}
          {progress.length > 0 && (
            <details className="operation-details">
              <summary>执行明细</summary>
              <ol>
                {progress.slice(-60).map((event) => {
                  const summary = eventSummary(event);
                  return (
                    <li key={event.id}>
                      <span>{summary.label}</span> {summary.detail}
                    </li>
                  );
                })}
              </ol>
            </details>
          )}
          {messages.length === 0 && progress.length === 0 && (
            <p className="muted">
              已开始{runLabels[run.kind]}，后续进展将在这里更新。
            </p>
          )}
        </div>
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
}) {
  const draftKey = useDraftKey();
  const client = useQueryClient();
  const [message, setMessage] = useStoredDraft(
    draftKey(task.id, "composer"),
    "",
  );
  const [priority, setPriority] = useState<MessagePriority>("immediate");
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
  };
  const runs = conversation?.runs ?? [];
  const entries = [
    ...messages
      .filter(
        (item) =>
          item.status !== "withdrawn" &&
          !(
            item.role === "assistant" &&
            item.phase === "commentary" &&
            item.runId &&
            runs.some((run) => run.id === item.runId)
          ),
      )
      .map((message) => ({
        at: message.createdAt,
        id: message.id,
        message,
        run: null,
        context: null,
      })),
    ...runs.map((run) => ({
      at: run.startedAt,
      id: run.id,
      run,
      message: null,
      context: null,
    })),
    ...(conversation?.questions ?? []).flatMap((question) =>
      question.status === "answered" && question.answeredAt
        ? [
            {
              at: question.answeredAt,
              id: question.id,
              context: question,
              message: null,
              run: null,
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
              context: approved,
              message: null,
              run: null,
            },
          ]
        : [],
    ),
  ].sort((a, b) => a.at.localeCompare(b.at));
  const queued = messages.filter(
    (item) => item.role === "user" && item.status === "queued",
  );
  const activeRun = runs.find(
    (run) => run.id === conversation?.activeRunId && run.status === "running",
  );
  const awaitingReply =
    send.isPending ||
    messages.some(
      (item) =>
        item.role === "user" &&
        ["received", "processing"].includes(item.status),
    );
  const latestDelivery = conversation?.deliveries.at(-1);
  return (
    <section
      className="conversation-panel collaborative-conversation"
      aria-label="研究对话"
    >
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
          entry.run ? (
            <WorkActivity
              key={entry.id}
              run={entry.run}
              messages={messages.filter(
                (item) =>
                  item.runId === entry.run?.id &&
                  item.role === "assistant" &&
                  item.phase === "commentary",
              )}
              events={stream.events}
              evidence={evidence}
              openEvidence={openEvidence}
              waitingForInput={
                pendingQuestion?.runId === entry.run.id ||
                plan?.runId === entry.run.id
              }
            />
          ) : entry.context ? (
            <ConfirmedResearchContext key={entry.id} context={entry.context} />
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
                      {
                        {
                          received: "已收到，准备处理",
                          queued: "已加入待办",
                          processing: "正在处理",
                          handled: "已处理",
                          withdrawn: "已撤回",
                        }[entry.message.status]
                      }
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
        {liveDrafts.map(([key, draft]) => (
          <article
            className="chat-message chat-assistant streaming-message"
            key={`stream:${key}`}
          >
            <header>
              <span className="message-author">研究助手</span>
              {!draft.finalized && (
                <span className="streaming-label">
                  <LoaderCircle className="spin" size={12} />
                  正在回复
                </span>
              )}
            </header>
            <Markdown
              text={draft.text}
              evidence={evidence}
              onEvidence={openEvidence}
              onArtifact={(id) => openArtifact(`delivery:${id}`)}
            />
          </article>
        ))}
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
        {pendingQuestion && (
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
        {plan && (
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
            rows={3}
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
      {questionId && pendingQuestion?.id === questionId && (
        <QuestionsDialog
          key={questionId}
          question={pendingQuestion}
          close={closeQuestion}
        />
      )}
    </section>
  );
}
