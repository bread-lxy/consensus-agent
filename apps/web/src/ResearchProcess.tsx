import type { Evidence, ResearchTask } from "@consensus/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUp, Check, LoaderCircle } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { api } from "./api";
import { ErrorNotice, Loading, Markdown } from "./components";
import { eventSummary, formatDate, messageOf } from "./model";
import type { useResearchEvents } from "./useResearchEvents";

export function ResearchProcess({
  task,
  evidence,
  openEvidence,
  stream,
}: {
  task: ResearchTask;
  evidence: Evidence[];
  openEvidence: (item: Evidence) => void;
  stream: ReturnType<typeof useResearchEvents>;
}) {
  const client = useQueryClient();
  const messages = useQuery({
    queryKey: ["messages", task.id],
    queryFn: () => api.messages(task.id),
  });
  const [message, setMessage] = useState("");
  const scroller = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const send = useMutation({
    mutationFn: () => api.sendMessage(task.id, message.trim()),
    onSuccess: () => {
      setMessage("");
      follow.current = true;
      void client.invalidateQueries({ queryKey: ["messages", task.id] });
      void client.invalidateQueries({ queryKey: ["research", task.id] });
    },
  });
  const draftText = Object.values(stream.drafts).join("\n\n");
  const messageCount = messages.data?.messages.length ?? 0;
  useEffect(() => {
    if ((draftText || messageCount > 0) && follow.current && scroller.current)
      scroller.current.scrollTop = scroller.current.scrollHeight;
  }, [draftText, messageCount]);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (message.trim()) send.mutate();
  };
  const events = stream.events.filter(
    (event) =>
      !["message.user", "message.assistant", "agent.delta"].includes(
        event.type,
      ),
  );
  return (
    <div className="process-layout">
      <section className="conversation-panel" aria-label="研究对话">
        <div
          className="conversation-scroll"
          ref={scroller}
          onScroll={() => {
            const el = scroller.current;
            if (el)
              follow.current =
                el.scrollHeight - el.scrollTop - el.clientHeight < 100;
          }}
        >
          {messages.isPending ? (
            <Loading label="正在读取对话…" />
          ) : messages.isError ? (
            <ErrorNotice
              message={messageOf(messages.error)}
              retry={() => void messages.refetch()}
            />
          ) : messageCount === 0 && !draftText ? (
            <div className="conversation-empty">
              <span className="eyebrow">研究记录</span>
              <h2>从问题开始</h2>
              <p>
                研究过程和回复将在这里更新。你可以随时补充范围、证据或需要检查的判断。
              </p>
            </div>
          ) : null}
          {messages.data?.messages.map((item) => (
            <article
              className={`chat-message chat-${item.role}`}
              key={`${item.createdAt}-${item.role}-${item.content}`}
            >
              <header>
                <span className="message-author">
                  {item.role === "user" ? "你" : "研究助手"}
                </span>
                <time dateTime={item.createdAt}>
                  {formatDate(item.createdAt, true)}
                </time>
              </header>
              <Markdown
                text={item.content}
                evidence={evidence}
                onEvidence={openEvidence}
              />
            </article>
          ))}
          {draftText && (
            <article className="chat-message chat-assistant streaming-message">
              <header>
                <span className="message-author">研究助手</span>
                <span className="streaming-label">
                  <LoaderCircle size={12} className="spin" />
                  正在回复
                </span>
              </header>
              <Markdown
                text={draftText}
                evidence={evidence}
                onEvidence={openEvidence}
              />
            </article>
          )}
        </div>
        <div className="composer-wrap">
          {send.isError && <ErrorNotice message={messageOf(send.error)} />}
          <form className="composer" onSubmit={submit}>
            <label className="sr-only" htmlFor="research-message">
              补充研究问题
            </label>
            <textarea
              id="research-message"
              rows={3}
              value={message}
              onChange={(event) => setMessage(event.target.value)}
              maxLength={12000}
              placeholder="补充研究范围，或提出需要进一步核对的问题…"
              onKeyDown={(event) => {
                if (
                  event.key === "Enter" &&
                  (event.metaKey || event.ctrlKey) &&
                  !event.nativeEvent.isComposing
                ) {
                  event.preventDefault();
                  if (message.trim() && !send.isPending) send.mutate();
                }
              }}
            />
            <footer>
              <span>Ctrl / ⌘ + Enter 发送</span>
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
        </div>
      </section>
      <aside className="event-panel">
        <header className="section-heading">
          <h2>执行记录</h2>
          <span
            className={`connection-state ${stream.connection === "connected" ? "connected" : ""}`}
          >
            <span />
            {stream.connection === "connected"
              ? "实时连接"
              : stream.connection === "reconnecting"
                ? "正在重连"
                : "连接中"}
          </span>
        </header>
        {events.length === 0 ? (
          <p className="muted event-empty">执行事件将在这里更新。</p>
        ) : (
          <ol className="event-list">
            {events
              .slice(-80)
              .reverse()
              .map((event) => {
                const summary = eventSummary(event);
                return (
                  <li key={event.id}>
                    <span className="event-marker">
                      {event.type === "assessment" &&
                      event.data.passed === true ? (
                        <Check size={10} />
                      ) : null}
                    </span>
                    <div>
                      <header>
                        <span>{summary.label}</span>
                        <time dateTime={event.timestamp}>
                          {formatDate(event.timestamp, true)}
                        </time>
                      </header>
                      {summary.detail && <p>{summary.detail}</p>}
                    </div>
                  </li>
                );
              })}
          </ol>
        )}
        <p className="event-footnote">
          显示最近的执行记录；已有研究结果保存在各内容页。
        </p>
      </aside>
    </div>
  );
}
