import { z } from "zod";
import type { UserQuestions } from "./collaboration-data";
import { useMutation } from "@tanstack/react-query";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  LoaderCircle,
  X,
} from "lucide-react";
import { useEffect, useRef } from "react";
import { ErrorNotice } from "./components";
import { useDraftKey, useStoredDraft, useSubmissionId } from "./collaboration-drafts";
import { messageOf } from "./model";

/** A question at a time, in the conversation; answers survive dismissal and refresh. */
export function QuestionsPanel({
  question,
  close,
  submit,
}: {
  question: UserQuestions;
  submit: (text: string, requestId: string) => Promise<void>;
  close: () => void;
}) {
  const key = useDraftKey();
  const panel = useRef<HTMLElement>(null);
  const submitting = useRef(false);
  const [answers, setAnswers] = useStoredDraft<Record<string, string>>(
    key(question.taskId, `answers:${question.id}`),
    question.answers, z.record(z.string(), z.string()),
  );
  const [savedIndex, setIndex] = useStoredDraft(
    key(question.taskId, `question-index:${question.id}`),
    0, z.number(),
  );
  const index = Number.isInteger(savedIndex)
    ? Math.max(0, Math.min(savedIndex, question.questions.length - 1))
    : 0;
  const item = question.questions[index];
  const submissionId = useSubmissionId(key(question.taskId, `submission:${question.id}`));
  const answer = useMutation({
    mutationFn: (values: Record<string, string>) => {
      const text = `[研究表单 ${question.id}]\n` + question.questions.map(item => `${item.prompt}\n回答：${values[item.id] ?? ""}`).join("\n\n");
      return submit(text, submissionId(text));
    },
    onSuccess: close,
    onSettled: () => {
      submitting.current = false;
    },
  });
  useEffect(() => {
    // An arriving question must not take focus from a message the user is typing.
    if (
      !document.activeElement?.matches(
        "input, textarea, [contenteditable=true]",
      )
    ) {
      panel.current?.focus({ preventScroll: true });
      const frame = requestAnimationFrame(() =>
        panel.current?.scrollIntoView?.({ block: "nearest" }),
      );
      return () => cancelAnimationFrame(frame);
    }
  }, []);
  if (!item) return null;
  const navigate = (next: number) => {
    setIndex(next);
    panel.current?.focus({ preventScroll: true });
  };
  const advance = (values: Record<string, string>) => {
    if (submitting.current || !values[item.id]?.trim()) return;
    if (index < question.questions.length - 1) return navigate(index + 1);
    const missing = question.questions.findIndex(
      (entry) => !values[entry.id]?.trim(),
    );
    if (missing >= 0) return navigate(missing);
    submitting.current = true;
    answer.mutate(values);
  };
  const choose = (label: string) => {
    if (submitting.current) return;
    const values = { ...answers, [item.id]: label };
    setAnswers(values);
    // Pass the new value directly: React state updates apply on the next render.
    advance(values);
  };
  return (
    <section
      ref={panel}
      className="questions-panel"
      aria-label={question.title}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (
          event.nativeEvent.isComposing ||
          event.keyCode === 229 ||
          answer.isPending
        )
          return;
        if (event.key === "Escape") {
          event.preventDefault();
          close();
          return;
        }
        if (
          (event.target as HTMLElement).closest(
            "input, textarea, [contenteditable=true]",
          )
        )
          return;
        if (event.altKey || event.ctrlKey || event.metaKey) return;
        const option = /^[1-9]$/.test(event.key)
          ? item.options[Number(event.key) - 1]
          : undefined;
        if (option) {
          event.preventDefault();
          choose(option.label);
        } else if (event.key === "ArrowLeft" && index > 0) {
          event.preventDefault();
          navigate(index - 1);
        } else if (
          event.key === "ArrowRight" &&
          index < question.questions.length - 1
        ) {
          event.preventDefault();
          navigate(index + 1);
        } else if (event.key === "Enter" && event.target === panel.current) {
          event.preventDefault();
          advance(answers);
        }
      }}
    >
      <header className="questions-panel-header">
        <span>{item.header ?? "问题"}</span>
        <div>
          {question.questions.length > 1 && (
            <>
              <button
                type="button"
                className="icon-button"
                aria-label="上一项问题"
                disabled={index === 0 || answer.isPending}
                onClick={() => navigate(index - 1)}
              >
                <ChevronLeft size={16} />
              </button>
              <span aria-live="polite" aria-atomic="true">
                {index + 1} / {question.questions.length}
              </span>
              <button
                type="button"
                className="icon-button"
                aria-label="下一项问题"
                disabled={
                  index === question.questions.length - 1 || answer.isPending
                }
                onClick={() => navigate(index + 1)}
              >
                <ChevronRight size={16} />
              </button>
            </>
          )}
          <button
            type="button"
            className="icon-button"
            aria-label="稍后回答"
            title="稍后回答，保留草稿"
            disabled={answer.isPending}
            onClick={close}
          >
            <X size={16} />
          </button>
        </div>
      </header>
      <div className="questions-panel-body" key={item.id}>
        <h3>{item.prompt}</h3>
        <p className="questions-panel-reason">{question.reason}</p>
        <div className="questions-panel-options">
          {item.options.map((option, optionIndex) => (
            <button
              key={option.label}
              type="button"
              className="questions-panel-option"
              aria-pressed={answers[item.id] === option.label}
              disabled={answer.isPending}
              onClick={() => choose(option.label)}
            >
              <span className="questions-panel-number" aria-hidden="true">
                {optionIndex + 1}
              </span>
              <span>
                <strong>{option.label}</strong>
                {option.description && <small>{option.description}</small>}
              </span>
              {answers[item.id] === option.label && (
                <Check size={15} aria-hidden="true" />
              )}
            </button>
          ))}
        </div>
      </div>
      {(item.allowCustom !== false || item.options.length === 0) && <textarea
        aria-label="你的回答或补充"
        rows={1}
        maxLength={4000}
        placeholder="或自行填写回答…"
        value={answers[item.id] ?? ""}
        disabled={answer.isPending}
        onChange={(event) =>
          setAnswers({ ...answers, [item.id]: event.target.value })
        }
        onKeyDown={(event) => {
          if (
            event.key === "Enter" &&
            !event.shiftKey &&
            !event.nativeEvent.isComposing &&
            event.keyCode !== 229
          ) {
            event.preventDefault();
            advance(answers);
          }
        }}
      />}
      {answer.isError && <ErrorNotice message={messageOf(answer.error)} />}
      <footer className="questions-panel-footer">
        <span>
          选择后{index === question.questions.length - 1 ? "提交" : "继续"} ·
          {(item.allowCustom !== false || item.options.length === 0) && "可自行填写"}
        </span>
        <button
          type="button"
          className="button button-primary"
          disabled={answer.isPending || !answers[item.id]?.trim()}
          onClick={() => advance(answers)}
        >
          {answer.isPending && <LoaderCircle size={14} className="spin" />}
          {index === question.questions.length - 1 ? "提交回答" : "下一项"}
        </button>
      </footer>
    </section>
  );
}
