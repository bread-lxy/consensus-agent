import {
  PlanContent,
  type ResearchPlan,
  type UserQuestions,
} from "@consensus/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, LoaderCircle, Plus, Trash2 } from "lucide-react";
import { api } from "./api";
import { ErrorNotice, Modal } from "./components";
import { planContent, useDraftKey, useStoredDraft } from "./conversation";
import { formatDate, messageOf } from "./model";

export function ConfirmedResearchContext({
  context,
}: {
  context: UserQuestions | ResearchPlan;
}) {
  const questions = "questions" in context ? context : null;
  const plan = "steps" in context ? context : null;
  const confirmedAt = questions?.answeredAt ?? plan?.approvedAt;
  return (
    <details className="confirmed-context">
      <summary>
        <span>
          {questions
            ? "已确认的需求"
            : `已批准的研究计划 · 版本 ${plan?.version}`}
        </span>
        {confirmedAt && (
          <time dateTime={confirmedAt}>{formatDate(confirmedAt, true)}</time>
        )}
      </summary>
      {questions && (
        <dl>
          {questions.questions.map((item) => (
            <div key={item.id}>
              <dt>{item.prompt}</dt>
              <dd>{questions.answers[item.id] ?? ""}</dd>
            </div>
          ))}
        </dl>
      )}
      {plan && (
        <>
          <h3>{plan.title}</h3>
          <dl>
            <div>
              <dt>研究目标</dt>
              <dd>{plan.objective}</dd>
            </div>
            <div>
              <dt>研究范围</dt>
              <dd>{plan.scope}</dd>
            </div>
          </dl>
          <ol>
            {plan.steps.map((step) => (
              <li key={step.id}>
                <strong>{step.title}</strong>
                <p>{step.description}</p>
              </li>
            ))}
          </ol>
          <dl>
            <div>
              <dt>交付内容</dt>
              <dd>{plan.deliverables.join("\n")}</dd>
            </div>
            {plan.constraints.length > 0 && (
              <div>
                <dt>约束与注意事项</dt>
                <dd>{plan.constraints.join("\n")}</dd>
              </div>
            )}
          </dl>
        </>
      )}
    </details>
  );
}

export function QuestionsDialog({
  question,
  close,
}: {
  question: UserQuestions;
  close: () => void;
}) {
  const draftKey = useDraftKey();
  const client = useQueryClient();
  const [answers, setAnswers] = useStoredDraft<Record<string, string>>(
    draftKey(question.taskId, `answers:${question.id}`),
    question.answers,
  );
  const [submissionId] = useStoredDraft(
    draftKey(question.taskId, `submission:${question.id}`),
    crypto.randomUUID(),
  );
  const answer = useMutation({
    mutationFn: () =>
      api.answerQuestions(question.taskId, question.id, {
        submissionId,
        answers,
      }),
    onSuccess: () => {
      void client.invalidateQueries({
        queryKey: ["conversation", question.taskId],
      });
      void client.invalidateQueries({
        queryKey: ["research", question.taskId],
      });
      close();
    },
  });
  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
      title={question.title}
      description={question.reason}
      wide
    >
      <form
        className="form-stack question-form"
        onSubmit={(event) => {
          event.preventDefault();
          answer.mutate();
        }}
      >
        {question.questions.map((item, index) => (
          <fieldset key={item.id}>
            <legend>
              {index + 1}. {item.prompt}
            </legend>
            <div className="question-options">
              {item.options.map((option) => (
                <button
                  key={option.label}
                  type="button"
                  className={`question-option ${answers[item.id] === option.label ? "selected" : ""}`}
                  aria-pressed={answers[item.id] === option.label}
                  onClick={() =>
                    setAnswers({ ...answers, [item.id]: option.label })
                  }
                >
                  <span>
                    {option.label}
                    {answers[item.id] === option.label && <Check size={15} />}
                  </span>
                  {option.description && <small>{option.description}</small>}
                </button>
              ))}
            </div>
            <label className="field">
              你的回答或补充
              <textarea
                rows={2}
                value={answers[item.id] ?? ""}
                maxLength={4000}
                required
                onChange={(event) =>
                  setAnswers({ ...answers, [item.id]: event.target.value })
                }
                placeholder="可以选择上方选项，也可以直接填写。"
              />
            </label>
          </fieldset>
        ))}
        <p className="field-hint">
          关闭窗口会保留草稿。提交回答后，助手会继续工作。
        </p>
        {answer.isError && <ErrorNotice message={messageOf(answer.error)} />}
        <footer className="form-actions">
          <button type="button" className="button button-quiet" onClick={close}>
            稍后回答
          </button>
          <button
            type="submit"
            className="button button-primary"
            disabled={
              answer.isPending ||
              question.questions.some((item) => !answers[item.id]?.trim())
            }
          >
            {answer.isPending && <LoaderCircle className="spin" size={15} />}
            提交回答
          </button>
        </footer>
      </form>
    </Modal>
  );
}

export function PlanEditor({
  plan,
  requestRevision,
}: {
  plan: ResearchPlan;
  requestRevision: () => void;
}) {
  const draftKey = useDraftKey();
  const client = useQueryClient();
  const [draft, setDraft] = useStoredDraft(
    draftKey(plan.taskId, `plan:${plan.id}`),
    { version: plan.version, content: planContent(plan) },
  );
  const changed =
    JSON.stringify(draft.content) !== JSON.stringify(planContent(plan));
  const stale = draft.version !== plan.version;
  const update = (patch: Partial<PlanContent>) =>
    setDraft({ ...draft, content: { ...draft.content, ...patch } });
  const save = useMutation({
    mutationFn: async (approve: boolean) => {
      const content = PlanContent.parse(draft.content);
      if (stale)
        throw new Error("计划已有新版本。请先读取新版本，再确认你的修改。");
      const saved = changed
        ? (await api.savePlan(plan.taskId, plan.id, draft.version, content))
            .plan
        : plan;
      setDraft({ version: saved.version, content: planContent(saved) });
      if (approve) await api.approvePlan(plan.taskId, saved.id, saved.version);
    },
    onSettled: () => {
      void client.invalidateQueries({
        queryKey: ["conversation", plan.taskId],
      });
      void client.invalidateQueries({ queryKey: ["research", plan.taskId] });
    },
  });
  return (
    <section className="plan-editor" aria-label="研究计划">
      <header>
        <span className="eyebrow">请检查研究计划</span>
        <h2>{plan.title}</h2>
        <p>可以直接编辑目标、范围与步骤，确认后开始收集资料。</p>
      </header>
      {stale && (
        <div className="plan-conflict" role="alert">
          <p>助手已提供新版本，你的草稿仍保留在这里。</p>
          <button
            className="text-button"
            type="button"
            onClick={() =>
              setDraft({ version: plan.version, content: planContent(plan) })
            }
          >
            读取最新计划
          </button>
        </div>
      )}
      <div className="plan-summary">
        <p>{draft.content.objective}</p>
        <p className="muted">{draft.content.scope}</p>
        <ol>
          {draft.content.steps.map((step) => (
            <li key={step.id}>{step.title}</li>
          ))}
        </ol>
      </div>
      <details className="plan-fields">
        <summary>编辑计划 · 版本 {draft.version}</summary>
        <div className="form-stack">
          <label className="field">
            计划名称
            <input
              maxLength={180}
              value={draft.content.title}
              onChange={(event) => update({ title: event.target.value })}
            />
          </label>
          <label className="field">
            研究目标
            <textarea
              rows={3}
              maxLength={4000}
              value={draft.content.objective}
              onChange={(event) => update({ objective: event.target.value })}
            />
          </label>
          <label className="field">
            研究范围
            <textarea
              rows={3}
              maxLength={4000}
              value={draft.content.scope}
              onChange={(event) => update({ scope: event.target.value })}
            />
          </label>
          <div className="plan-steps">
            {draft.content.steps.map((step, index) => (
              <fieldset key={step.id}>
                <legend>步骤 {index + 1}</legend>
                <label className="field">
                  步骤名称
                  <input
                    value={step.title}
                    maxLength={200}
                    onChange={(event) =>
                      update({
                        steps: draft.content.steps.map((item) =>
                          item.id === step.id
                            ? { ...item, title: event.target.value }
                            : item,
                        ),
                      })
                    }
                  />
                </label>
                <label className="field">
                  执行内容
                  <textarea
                    rows={2}
                    maxLength={3000}
                    value={step.description}
                    onChange={(event) =>
                      update({
                        steps: draft.content.steps.map((item) =>
                          item.id === step.id
                            ? { ...item, description: event.target.value }
                            : item,
                        ),
                      })
                    }
                  />
                </label>
                {draft.content.steps.length > 1 && (
                  <button
                    type="button"
                    className="text-button"
                    aria-label={`移除步骤 ${index + 1}`}
                    onClick={() =>
                      update({
                        steps: draft.content.steps.filter(
                          (item) => item.id !== step.id,
                        ),
                      })
                    }
                  >
                    <Trash2 size={13} />
                    移除此步骤
                  </button>
                )}
              </fieldset>
            ))}
            <button
              type="button"
              className="text-button"
              disabled={draft.content.steps.length >= 20}
              onClick={() =>
                update({
                  steps: [
                    ...draft.content.steps,
                    { id: crypto.randomUUID(), title: "", description: "" },
                  ],
                })
              }
            >
              <Plus size={14} />
              添加步骤
            </button>
          </div>
          <label className="field">
            交付内容（每行一项）
            <textarea
              rows={3}
              value={draft.content.deliverables.join("\n")}
              onChange={(event) =>
                update({ deliverables: event.target.value.split("\n") })
              }
            />
          </label>
          <label className="field">
            约束与注意事项（每行一项）
            <textarea
              rows={2}
              value={draft.content.constraints.join("\n")}
              onChange={(event) =>
                update({
                  constraints: event.target.value
                    ? event.target.value.split("\n")
                    : [],
                })
              }
            />
          </label>
        </div>
      </details>
      {save.isError && (
        <ErrorNotice
          message={
            save.error instanceof Error && save.error.name === "ZodError"
              ? "请完整填写计划名称、目标、范围和每个步骤，并检查空白行。"
              : messageOf(save.error)
          }
        />
      )}
      <footer className="plan-actions">
        <button
          className="button button-quiet"
          type="button"
          onClick={requestRevision}
        >
          请助手修改计划
        </button>
        <button
          className="button button-quiet"
          type="button"
          disabled={!changed || stale || save.isPending}
          onClick={() => save.mutate(false)}
        >
          保存修改
        </button>
        <button
          className="button button-primary"
          type="button"
          disabled={stale || save.isPending}
          onClick={() => save.mutate(true)}
        >
          {save.isPending && <LoaderCircle size={15} className="spin" />}
          确认计划并开始
        </button>
      </footer>
      <p className="field-hint">
        草稿自动保存在当前浏览器；保存修改后可在其他设备查看。
      </p>
    </section>
  );
}
