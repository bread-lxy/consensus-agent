import {
  PlanContent,
  type ResearchPlan,
  type UserQuestions,
} from "./collaboration-data";
import { useMutation } from "@tanstack/react-query";
import { LoaderCircle, Plus, Trash2 } from "lucide-react";
import { ErrorNotice } from "./components";
import { planContent, useDraftKey, useStoredDraft, useSubmissionId, PlanDraftSchema } from "./collaboration-drafts";
import { messageOf } from "./model";
const formatDate = (value: string, _time?: boolean) => new Date(value).toLocaleString();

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

export function PlanEditor({
  plan,
  requestRevision,
  submit,
  content,
  onContentChange,
  editorOnly = false,
}: {
  plan: ResearchPlan;
  submit: (text: string, requestId: string) => Promise<void>;
  requestRevision: () => void;
  content?: PlanContent;
  onContentChange?: (value: PlanContent) => void;
  editorOnly?: boolean;
}) {
  const draftKey = useDraftKey();
  const [storedDraft, setStoredDraft] = useStoredDraft(
    draftKey(plan.taskId, `plan:${plan.id}`),
    { version: plan.version, content: planContent(plan) }, PlanDraftSchema,
  );
  const draft = content ? { version: plan.version, content } : storedDraft;
  const setDraft = (value: typeof storedDraft) => content && onContentChange ? onContentChange(value.content) : setStoredDraft(value);
  const submissionId = useSubmissionId(draftKey(plan.taskId, `plan-submit:${plan.id}`));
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
      if (!approve) { setDraft({ version: plan.version, content }); return; }
      const text = `[研究表单 ${plan.id}]\n我已确认以下研究计划，请结合现有研究继续处理：\n${JSON.stringify(content, null, 2)}`;
      await submit(text, submissionId(text));
    },
  });
  return (
    <section className="plan-editor" aria-label="研究计划">
      <header>
        <span className="eyebrow">请检查研究计划</span>
        <h2>{plan.title}</h2>
        <p>可以编辑目标、范围与步骤，确认后作为消息发送给研究助手。</p>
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
              aria-label="计划名称"
              value={draft.content.title}
              onChange={(event) => update({ title: event.target.value })}
            />
          </label>
          <label className="field">
            研究目标
            <textarea
              rows={3}
              maxLength={4000}
              aria-label="研究目标"
              value={draft.content.objective}
              onChange={(event) => update({ objective: event.target.value })}
            />
          </label>
          <label className="field">
            研究范围
            <textarea
              rows={3}
              maxLength={4000}
              aria-label="研究范围"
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
              aria-label="交付内容（每行一项）"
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
              aria-label="约束与注意事项（每行一项）"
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
      {!editorOnly && <footer className="plan-actions">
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
          保存草稿
        </button>
        <button
          className="button button-primary"
          type="button"
          disabled={stale || save.isPending}
          onClick={() => save.mutate(true)}
        >
          {save.isPending && <LoaderCircle size={15} className="spin" />}
          确认计划并发送
        </button>
      </footer>}
      <p className="field-hint">
        草稿自动保存在当前浏览器；确认发送后，修改内容保存在研究对话中。
      </p>
    </section>
  );
}
