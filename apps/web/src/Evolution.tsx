import {
  type AgentRevision,
  type EvolutionBudget,
  type EvolutionOverview,
  type EvolutionRun,
  EvolutionStartInput,
} from "@consensus/contracts";
import * as Tabs from "@radix-ui/react-tabs";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  GitBranch,
  LoaderCircle,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Square,
} from "lucide-react";
import { type FormEvent, useState } from "react";
import { Link } from "react-router-dom";
import { useAccount } from "./account";
import { Empty, ErrorNotice, Loading, Modal } from "./components";
import {
  ArtifactChanges,
  Evaluation,
  Experiences,
  TaskPairs,
  Usage,
  Versions,
} from "./EvolutionPanels";
import { evolutionApi } from "./evolution-api";
import { formatDate, messageOf } from "./model";
import "./evolution.css";

const defaultBudget: EvolutionBudget = {
  maxGenerations: 2,
  candidatesPerGeneration: 1,
  maxModelRequests: 200,
  maxTokens: 2000000,
  maxToolCalls: 300,
  maxWallTimeMinutes: 120,
  maxRevisions: 3,
};
const budgetFields: {
  key: keyof EvolutionBudget;
  label: string;
  min: number;
  max: number;
}[] = [
  { key: "maxGenerations", label: "演化代数上限", min: 1, max: 20 },
  { key: "candidatesPerGeneration", label: "每代候选数量", min: 1, max: 4 },
  { key: "maxModelRequests", label: "模型请求上限", min: 1, max: 100000 },
  { key: "maxTokens", label: "Token 上限", min: 1, max: 1000000000 },
  { key: "maxToolCalls", label: "工具调用上限", min: 1, max: 100000 },
  {
    key: "maxWallTimeMinutes",
    label: "执行时长上限（分钟）",
    min: 1,
    max: 10080,
  },
  { key: "maxRevisions", label: "研究报告修订次数上限", min: 0, max: 3 },
];
const runLabels: Record<EvolutionRun["status"], string> = {
  queued: "等待执行",
  running: "正在演化",
  paused: "已暂停",
  waiting_provider: "等待模型服务",
  awaiting_review: "等待审核",
  completed: "已完成",
  cancelled: "已取消",
  failed: "执行失败",
};
const phaseLabels: Record<EvolutionRun["phase"], string> = {
  collect: "整理经验",
  propose: "生成候选",
  development: "开发评测",
  confirmation: "独立确认评测",
  meta_evaluation: "改进能力评测",
  review: "人工审核",
  finished: "执行结束",
};
const modeLabels: Record<EvolutionRun["mode"], string> = {
  recursive: "递归演化",
  fixed_meta: "固定改进器",
  memory_only: "仅积累经验",
  fixed: "固定 Agent 对照",
};
const candidateLabels = {
  proposed: "已提出",
  evaluating: "正在评测",
  accepted: "开发评测通过",
  rejected: "未通过评测",
  failed: "评测失败",
};
function eligibleForReview(run: EvolutionRun, revision: AgentRevision) {
  return (
    run.status === "awaiting_review" &&
    run.incumbentRevisionId === revision.id &&
    run.confirmation?.revisionId === revision.id &&
    run.confirmation.evaluation?.eligible === true &&
    (run.mode !== "recursive" ||
      run.metaEvaluation?.evaluation?.eligible === true)
  );
}
type Action =
  | { kind: "pause" | "resume" | "cancel" | "confirm"; run: EvolutionRun }
  | { kind: "approve"; revision: AgentRevision; runId: string }
  | { kind: "activate" | "rollback"; revision: AgentRevision };
class ActivationFailure extends Error {
  constructor(
    readonly revision: AgentRevision,
    cause: unknown,
  ) {
    super(
      `审核已保存，但启用失败：${messageOf(cause)}。可以重试启用，原有版本继续使用。`,
    );
  }
}
async function performAction(action: Action) {
  if ("run" in action) return evolutionApi[action.kind](action.run.id);
  if (action.kind === "approve") {
    const approved = await evolutionApi.approve(action.revision, action.runId);
    try {
      return await evolutionApi.activate(approved);
    } catch (error) {
      throw new ActivationFailure(approved, error);
    }
  }
  return evolutionApi[action.kind](action.revision);
}
export function Evolution() {
  const account = useAccount();
  const client = useQueryClient();
  const queryKey = ["evolution", account?.id ?? "session"];
  const query = useQuery({
    queryKey,
    queryFn: evolutionApi.overview,
    refetchInterval: 5000,
  });
  const [tab, setTab] = useState<"runs" | "versions" | "experiences" | "usage">(
    "runs",
  );
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [confirmation, setConfirmation] = useState<Action | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const action = useMutation({
    mutationFn: performAction,
    onError: async (error) => {
      if (error instanceof ActivationFailure) {
        setConfirmation({ kind: "activate", revision: error.revision });
        setAcknowledged(false);
        await client.invalidateQueries({ queryKey });
      }
    },
    onSuccess: async () => {
      setConfirmation(null);
      setAcknowledged(false);
      await client.invalidateQueries({ queryKey });
    },
  });
  const start = useMutation({
    mutationFn: evolutionApi.start,
    onSuccess: async (run) => {
      setCreateOpen(false);
      setSelectedRunId(run.id);
      setTab("runs");
      await client.invalidateQueries({ queryKey });
    },
  });
  const diagnostics = useMutation({ mutationFn: evolutionApi.diagnostics });
  const requestAction = (next: Action) => {
    action.reset();
    if (next.kind === "pause" || next.kind === "resume") action.mutate(next);
    else {
      setAcknowledged(false);
      setConfirmation(next);
    }
  };
  const data = query.data;
  const active = data?.revisions.find(
    (revision) => revision.id === data.activeRevisionId,
  );
  const selectedRun =
    data?.runs.find((run) => run.id === selectedRunId) ?? data?.runs[0];
  const disabled = action.isPending || query.isError;
  return (
    <div className="page evolution-page">
      <header className="page-heading">
        <div>
          <span className="eyebrow">账户 Agent</span>
          <h1>RSI 自进化</h1>
          <p>
            从研究经历提出改动，通过独立评测与人工审核更新后续任务使用的版本。
          </p>
        </div>
        <div className="evolution-actions">
          <button
            type="button"
            className="button button-quiet"
            disabled={!data?.available || diagnostics.isPending}
            onClick={() => diagnostics.mutate()}
          >
            {diagnostics.isPending && (
              <LoaderCircle size={16} className="spin" />
            )}
            {diagnostics.isPending ? "正在检查云端执行…" : "检查云端执行"}
          </button>
          <button
            type="button"
            className="button button-quiet"
            aria-label="刷新演化记录"
            disabled={query.isFetching}
            onClick={() => void query.refetch()}
          >
            <RefreshCw size={16} />
          </button>
          <button
            type="button"
            className="button button-primary"
            disabled={!data?.available || query.isError}
            onClick={() => {
              start.reset();
              setCreateOpen(true);
            }}
          >
            <Plus size={16} />
            创建演化计划
          </button>
        </div>
      </header>
      {query.isPending && <Loading label="正在读取账户演化记录…" />}
      {query.isError && (
        <ErrorNotice
          message={messageOf(query.error)}
          retry={() => void query.refetch()}
        />
      )}
      {action.isError && !confirmation && (
        <ErrorNotice message={messageOf(action.error)} />
      )}
      {diagnostics.isError && (
        <ErrorNotice
          message={messageOf(diagnostics.error)}
          retry={() => diagnostics.mutate()}
        />
      )}
      {diagnostics.data && (
        <section className="evolution-service-message" role="status">
          <h2>云端功能检查通过</h2>
          <p>
            研究执行、候选修改、后代继承均已通过。模型调用 0 次，当前 Agent
            版本保持不变。
          </p>
          <p>检查时间：{formatDate(diagnostics.data.checkedAt, true)}</p>
        </section>
      )}
      {data && (
        <>
          <section className="evolution-current" aria-label="当前 Agent 版本">
            <GitBranch size={20} aria-hidden="true" />
            <div>
              <span className="field-caption">当前使用</span>
              <h2>{active?.name ?? "现有研究 Agent"}</h2>
              <p>
                {active
                  ? `第 ${active.generation} 代 · ${formatDate(active.createdAt, true)}`
                  : "自进化产生的改进经你审核启用后，将用于新建研究。"}
              </p>
            </div>
            <Link className="text-button" to="/strategies">
              研究质量评估
            </Link>
          </section>
          {!data.available && (
            <section className="evolution-service-message" role="status">
              <h2>
                {data.executionState === "starting"
                  ? "正在启动云端自进化服务"
                  : "自进化实验暂不可用"}
              </h2>
              <p>
                {data.executionState === "starting"
                  ? "首次连接可能需要约一分钟，页面会自动更新。"
                  : "当前工作区暂时无法执行演化计划。你仍可查看已有实验和版本记录。"}
              </p>
            </section>
          )}
          <Tabs.Root
            value={tab}
            onValueChange={(value) => setTab(value as typeof tab)}
          >
            <Tabs.List className="evolution-tabs" aria-label="演化记录">
              {(
                [
                  ["runs", "计划与评测"],
                  ["versions", "版本与改动"],
                  ["experiences", "研究经验"],
                  ["usage", "用量记录"],
                ] as const
              ).map(([key, label]) => (
                <Tabs.Trigger key={key} value={key}>
                  {label}
                </Tabs.Trigger>
              ))}
            </Tabs.List>
            <Tabs.Content value={tab}>
              {tab === "runs" &&
                (data.runs.length ? (
                  <div className="evolution-workspace">
                    <nav className="evolution-run-list" aria-label="演化计划">
                      {data.runs.map((run) => (
                        <button
                          key={run.id}
                          type="button"
                          className={
                            selectedRun?.id === run.id ? "is-selected" : ""
                          }
                          aria-current={
                            selectedRun?.id === run.id ? "true" : undefined
                          }
                          onClick={() => setSelectedRunId(run.id)}
                        >
                          <span
                            className={`small-tag evolution-status-${run.status}`}
                          >
                            {runLabels[run.status]}
                          </span>
                          <strong>{run.objective}</strong>
                          <small>
                            {modeLabels[run.mode]} · {formatDate(run.createdAt)}
                          </small>
                        </button>
                      ))}
                    </nav>
                    {selectedRun && (
                      <RunDetails
                        run={selectedRun}
                        data={data}
                        disabled={disabled}
                        onAction={requestAction}
                      />
                    )}
                  </div>
                ) : (
                  <Empty title="尚无演化计划">
                    创建计划后，可以查看候选改动、实际评测和调用用量。
                  </Empty>
                ))}
              {tab === "versions" && (
                <Versions
                  data={data}
                  disabled={disabled}
                  onAction={requestAction}
                />
              )}
              {tab === "experiences" && <Experiences data={data} />}
              {tab === "usage" && (
                <section className="evolution-section">
                  <h2>计划用量</h2>
                  <p className="muted">
                    以下为实际记录的调用和执行用量。金额未计价；收费以模型和工具服务商账户为准。
                  </p>
                  {data.runs.length ? (
                    data.runs.map((run) => (
                      <article className="evolution-usage-record" key={run.id}>
                        <h3>{run.objective}</h3>
                        <Usage run={run} />
                        <p className="field-hint">
                          {run.models.research.modelId} ·{" "}
                          {runLabels[run.status]}
                        </p>
                      </article>
                    ))
                  ) : (
                    <p className="muted">尚无用量记录。</p>
                  )}
                </section>
              )}
            </Tabs.Content>
          </Tabs.Root>
        </>
      )}
      <Modal
        open={createOpen}
        onOpenChange={(open) => {
          if (!start.isPending) setCreateOpen(open);
        }}
        title="创建有界演化计划"
        description="计划使用当前账户默认模型。所有数值都是停止上限，实际执行可能提前结束。"
        wide
      >
        {createOpen && (
          <CreatePlan
            pending={start.isPending}
            error={start.error}
            onSubmit={(input) => start.mutate(input)}
            onCancel={() => setCreateOpen(false)}
          />
        )}
      </Modal>
      <Modal
        open={Boolean(confirmation)}
        onOpenChange={(open) => {
          if (!open && !action.isPending) {
            setConfirmation(null);
            action.reset();
          }
        }}
        title={confirmation ? actionTitle(confirmation) : "确认操作"}
        description={
          confirmation ? actionDescription(confirmation) : "请核对操作。"
        }
      >
        {confirmation && (
          <form
            className="form-stack"
            onSubmit={(event) => {
              event.preventDefault();
              if (acknowledged && !action.isPending)
                action.mutate(confirmation);
            }}
          >
            {"revision" in confirmation && (
              <dl className="evolution-properties">
                <div>
                  <dt>目标版本</dt>
                  <dd>{confirmation.revision.name}</dd>
                </div>
                <div>
                  <dt>内容指纹</dt>
                  <dd className="evolution-hash">
                    {confirmation.revision.contentHash}
                  </dd>
                </div>
              </dl>
            )}
            <label className="evolution-check">
              <input
                type="checkbox"
                checked={acknowledged}
                onChange={(event) => setAcknowledged(event.target.checked)}
              />
              {confirmation.kind === "confirm"
                ? "我已检查候选，确认执行独立评测并使用计划剩余额度。"
                : "我已查看相关记录，确认执行此操作。"}
            </label>
            {action.isError && (
              <ErrorNotice message={messageOf(action.error)} />
            )}
            <footer className="form-actions">
              <button
                type="button"
                className="button button-quiet"
                disabled={action.isPending}
                onClick={() => setConfirmation(null)}
              >
                返回
              </button>
              <button
                type="submit"
                className="button button-primary"
                disabled={!acknowledged || action.isPending}
              >
                {action.isPending ? "正在提交…" : actionTitle(confirmation)}
              </button>
            </footer>
          </form>
        )}
      </Modal>
    </div>
  );
}

function CreatePlan({
  pending,
  error,
  onSubmit,
  onCancel,
}: {
  pending: boolean;
  error: Error | null;
  onSubmit: (input: EvolutionStartInput) => void;
  onCancel: () => void;
}) {
  const [objective, setObjective] = useState("");
  const [mode, setMode] = useState<EvolutionRun["mode"]>("recursive");
  const [budget, setBudget] = useState(defaultBudget);
  const [acknowledged, setAcknowledged] = useState(false);
  const [validation, setValidation] = useState("");
  const developmentResearches =
    budget.maxGenerations * budget.candidatesPerGeneration * 24;
  const metaResearches = mode === "recursive" ? 24 : 0;
  const plannedResearches = developmentResearches + metaResearches + 24;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const input = EvolutionStartInput.safeParse({ objective, mode, budget });
    if (!input.success) {
      setValidation(
        "请填写至少五个字符的目标，并检查所有上限。上限必须为范围内的整数。",
      );
      return;
    }
    if (acknowledged && !pending) onSubmit(input.data);
  };
  return (
    <form className="form-stack" onSubmit={submit}>
      <label className="field">
        改进目标
        <textarea
          value={objective}
          onChange={(event) => setObjective(event.target.value)}
          rows={4}
          minLength={5}
          maxLength={12000}
          required
          placeholder="说明已观察到的问题、涉及的研究步骤和期望改善的行为。"
        />
      </label>
      <label className="field">
        实验模式
        <select
          value={mode}
          onChange={(event) =>
            setMode(event.target.value as EvolutionRun["mode"])
          }
        >
          {Object.entries(modeLabels).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <p className="field-hint">
        递归演化评价研究能力与后续改进能力；其他模式用于保持改进器、仅保留经验或固定
        Agent 的对照实验。
      </p>
      <fieldset className="evolution-budget">
        <legend>执行上限</legend>
        <div className="evolution-budget-grid">
          {budgetFields.map(({ key, label, min, max }) => (
            <label className="field" key={key}>
              {label}
              <input
                type="number"
                min={min}
                max={max}
                step={1}
                required
                value={budget[key]}
                onChange={(event) =>
                  setBudget((previous) => ({
                    ...previous,
                    [key]: Number(event.target.value),
                  }))
                }
              />
            </label>
          ))}
        </div>
      </fieldset>
      <section className="evolution-estimate" aria-label="计划规模预估">
        <h3>计划规模预估</h3>
        <p>
          按当前任务集完整执行，预计 {plannedResearches} 次研究：开发{" "}
          {developmentResearches} 次、改进能力诊断 {metaResearches} 次、独立确认
          24 次。
        </p>
        <p>
          仅按每次研究生成与独立评审各调用一次计算，至少需要{" "}
          {plannedResearches * 2}{" "}
          次模型请求；候选修改、检索和修订还会增加调用。实际需求通常更多，当前预算可能只能完成部分实验。
        </p>
        <p>
          候选未通过或达到上限时会提前结束。任务集和使用上限不会为完成实验自动调整。
        </p>
      </section>
      <p className="field-hint">
        模型请求、Token、工具调用、执行时间分别计数。Token
        在响应返回后结算，在途响应可能超过剩余额度。候选与基线评测都会使用额度，上限不保证完成评测，也不代表预计费用。失败调用同样可能计费。
      </p>
      <label className="evolution-check">
        <input
          type="checkbox"
          checked={acknowledged}
          onChange={(event) => setAcknowledged(event.target.checked)}
        />
        我已确认默认模型和上述使用上限；完成演化后另行审核和启用版本。
      </label>
      {validation && <ErrorNotice message={validation} />}
      {error && <ErrorNotice message={messageOf(error)} />}
      <footer className="form-actions">
        <button
          type="button"
          className="button button-quiet"
          disabled={pending}
          onClick={onCancel}
        >
          取消
        </button>
        <button
          type="submit"
          className="button button-primary"
          disabled={!acknowledged || objective.trim().length < 5 || pending}
        >
          {pending && <LoaderCircle size={16} className="spin" />}
          {pending ? "正在创建…" : "创建并开始演化"}
        </button>
      </footer>
    </form>
  );
}

function RunDetails({
  run,
  data,
  disabled,
  onAction,
}: {
  run: EvolutionRun;
  data: EvolutionOverview;
  disabled: boolean;
  onAction: (action: Action) => void;
}) {
  const canPause = ["queued", "running", "waiting_provider"].includes(
    run.status,
  );
  const canResume = ["paused", "waiting_provider"].includes(run.status);
  const canCancel = !["completed", "cancelled", "failed"].includes(run.status);
  const confirmationRevision = data.revisions.find(
    (revision) => revision.id === run.confirmation?.revisionId,
  );
  return (
    <article className="evolution-run-details">
      <header className="evolution-section-heading">
        <div>
          <span className="eyebrow">
            {modeLabels[run.mode]} · 第 {run.generation} /{" "}
            {run.budget.maxGenerations} 代
          </span>
          <h2>{run.objective}</h2>
          <p role="status">
            {runLabels[run.status]} · {phaseLabels[run.phase]}
          </p>
        </div>
        <div className="evolution-actions">
          {canPause && (
            <button
              type="button"
              className="button button-quiet"
              disabled={disabled}
              onClick={() => onAction({ kind: "pause", run })}
            >
              <Pause size={15} />
              暂停
            </button>
          )}
          {canResume && (
            <button
              type="button"
              className="button button-quiet"
              disabled={disabled}
              onClick={() => onAction({ kind: "resume", run })}
            >
              <Play size={15} />
              恢复
            </button>
          )}
          {canCancel && (
            <button
              type="button"
              className="button button-quiet"
              disabled={disabled}
              onClick={() => onAction({ kind: "cancel", run })}
            >
              <Square size={15} />
              取消计划
            </button>
          )}
        </div>
      </header>
      {run.error && <ErrorNotice message={run.error} />}
      {run.pauseReason && (
        <p className="evolution-explanation" role="status">
          {run.pauseReason}
        </p>
      )}
      <Usage run={run} />
      <details className="evolution-details">
        <summary>模型与评测版本</summary>
        <dl className="evolution-properties">
          <div>
            <dt>任务集</dt>
            <dd>{run.tasksetVersion}</dd>
          </div>
          <div>
            <dt>评价器</dt>
            <dd>{run.evaluatorVersion}</dd>
          </div>
          {(
            [
              ["research", "研究模型"],
              ["improver", "改进模型"],
              ["reviewer", "评审模型"],
            ] as const
          ).map(([key, label]) => (
            <div key={key}>
              <dt>{label}</dt>
              <dd>{run.models[key].modelId}</dd>
            </div>
          ))}
          <div>
            <dt>任务集指纹</dt>
            <dd className="evolution-hash">{run.tasksetHash}</dd>
          </div>
        </dl>
      </details>
      <section className="evolution-section">
        <h3>候选与开发评测</h3>
        {run.candidates.length ? (
          run.candidates.map((candidate) => {
            const revision = data.revisions.find(
              (item) => item.id === candidate.revisionId,
            );
            return (
              <article className="evolution-candidate" key={candidate.id}>
                <header>
                  <h4>
                    {revision?.name ?? `第 ${candidate.generation} 代候选`}
                  </h4>
                  <span className="small-tag">
                    {candidateLabels[candidate.status]}
                  </span>
                </header>
                {candidate.error && <ErrorNotice message={candidate.error} />}
                <Evaluation evaluation={candidate.evaluation} />
                <TaskPairs pairs={candidate.pairs} />
                {revision && (
                  <ArtifactChanges
                    revision={revision}
                    parent={data.revisions.find(
                      (item) => item.id === revision.parentId,
                    )}
                  />
                )}
              </article>
            );
          })
        ) : (
          <p className="muted">
            尚未生成候选。完成的评测将在这里显示实际结果。
          </p>
        )}
      </section>
      <section className="evolution-section">
        <h3>独立确认评测</h3>
        <p className="field-hint">
          使用独立任务检验候选。开发评测成绩不代表这里的结果。
        </p>
        <Evaluation evaluation={run.confirmation?.evaluation ?? null} />
        {run.confirmation && <TaskPairs pairs={run.confirmation.pairs} />}
        {run.status === "awaiting_review" && !run.confirmation && (
          <button
            type="button"
            className="button button-primary"
            disabled={disabled}
            onClick={() => onAction({ kind: "confirm", run })}
          >
            执行独立确认评测
          </button>
        )}
      </section>
      {run.mode === "recursive" && (
        <section className="evolution-section">
          <h3>改进能力评测</h3>
          <p className="field-hint">
            比较原改进器和候选改进器产生的后代在开发任务中的表现。这项诊断尚不能说明独立任务上的迁移效果。
          </p>
          <Evaluation evaluation={run.metaEvaluation?.evaluation ?? null} />
          {run.metaEvaluation && <TaskPairs pairs={run.metaEvaluation.pairs} />}
        </section>
      )}
      {confirmationRevision && (
        <section className="evolution-section">
          <h3>人工审核</h3>
          <p>
            {eligibleForReview(run, confirmationRevision)
              ? "本次独立评测满足审核条件，可以核对版本内容，确认后审核并启用。"
              : "独立确认或改进能力评测尚未满足条件，暂不能审核和启用。"}
          </p>
          <button
            type="button"
            className="button button-primary"
            disabled={
              disabled ||
              !eligibleForReview(run, confirmationRevision) ||
              confirmationRevision.status === "approved"
            }
            onClick={() =>
              onAction({
                kind: "approve",
                revision: confirmationRevision,
                runId: run.id,
              })
            }
          >
            {confirmationRevision.status === "approved"
              ? "已完成审核"
              : "审核并启用"}
          </button>
        </section>
      )}
    </article>
  );
}

function actionTitle(action: Action): string {
  return {
    pause: "暂停计划",
    resume: "恢复计划",
    cancel: "确认取消计划",
    confirm: "确认执行独立评测",
    approve: "确认审核并启用",
    activate: "确认启用版本",
    rollback: "确认回退版本",
  }[action.kind];
}
function actionDescription(action: Action): string {
  if (action.kind === "confirm")
    return "独立评测使用计划剩余预算。完成评测后仍需人工审核与启用。";
  if (action.kind === "approve")
    return "请检查修改内容和独立评测。确认后先保存与内容指纹绑定的审核记录，再启用该版本用于后续研究。";
  if (action.kind === "activate")
    return "此版本将用于后续研究；已经创建的任务保留原有版本。";
  if (action.kind === "rollback")
    return action.revision.status === "baseline"
      ? "后续研究将恢复原有 AI SDK 生产 Agent，已保存的研究与评测记录继续保留。"
      : "后续研究将使用所选历史版本，已保存的研究与评测记录继续保留。";
  if (action.kind === "cancel")
    return "停止此计划后续执行，已产生的版本、经验、评测和使用记录继续保留。";
  return "请核对计划状态。";
}
