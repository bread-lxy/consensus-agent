import type { StrategyVersion, TaskStatus } from "@consensus/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, FlaskConical, LoaderCircle, Play } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { api, type EvaluationInspection } from "./api";
import { ErrorNotice, Loading, Modal } from "./components";
import { formatDate, messageOf, statusLabels } from "./model";

const ended = new Set([
  "completed",
  "completed_with_gaps",
  "failed",
  "cancelled",
]);
const number = (value: number | null) =>
  value === null ? "—" : value.toFixed(2);
const taskLabel = (status: string) =>
  statusLabels[status as TaskStatus] ??
  (status === "missing" ? "记录缺失" : status);

export function evaluationProgress(data: EvaluationInspection) {
  const total = data.run.pairs.length * 2;
  const completed = data.statuses.filter(
    (item) =>
      item.status === "completed" || item.status === "completed_with_gaps",
  ).length;
  const stopped = data.statuses.filter(
    (item) => item.status === "failed" || item.status === "cancelled",
  ).length;
  const waiting = data.statuses.filter(
    (item) =>
      item.status.startsWith("waiting") || item.status === "interrupted",
  ).length;
  return {
    total,
    completed,
    stopped,
    waiting,
    settled: data.statuses.filter((item) => ended.has(item.status)).length,
  };
}

export function StrategyEvaluations({
  strategy,
}: {
  strategy: StrategyVersion;
}) {
  const client = useQueryClient();
  const [expanded, setExpanded] = useState(strategy.status === "candidate");
  const [confirm, setConfirm] = useState(false);
  const [selected, setSelected] = useState<string>();
  const runs = useQuery({
    queryKey: ["strategy-runs", strategy.id],
    queryFn: () => api.strategyRuns(strategy.id),
    enabled: expanded,
    refetchInterval: (query) =>
      query.state.data?.runs.some((run) => !run.completedAt) ? 8_000 : false,
  });
  const launch = useMutation({
    mutationFn: () => api.evaluateStrategy(strategy.id),
    onSuccess: ({ run }) => {
      setSelected(run.id);
      setExpanded(true);
      setConfirm(false);
      void client.invalidateQueries({
        queryKey: ["strategy-runs", strategy.id],
      });
      void client.invalidateQueries({ queryKey: ["tasks"] });
      toast.success("对照评测已创建");
    },
  });
  const sorted = [...(runs.data?.runs ?? [])].sort(
    (a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt),
  );
  const selectedId = selected ?? sorted[0]?.id;
  const ongoing = sorted.some((run) => !run.completedAt);
  return (
    <section className="strategy-evaluations">
      <div className="evaluation-toolbar">
        <button
          type="button"
          className="text-button"
          onClick={() => setExpanded(!expanded)}
        >
          <FlaskConical size={14} />
          {expanded ? "收起对照评测" : "查看对照评测"}
        </button>
        {strategy.status === "candidate" && (
          <button
            className="button button-quiet"
            type="button"
            disabled={launch.isPending || ongoing}
            onClick={() => {
              launch.reset();
              setConfirm(true);
            }}
          >
            <Play size={13} />
            {ongoing ? "评测进行中" : "发起对照评测"}
          </button>
        )}
      </div>
      {expanded &&
        (runs.isPending ? (
          <Loading label="正在读取评测…" />
        ) : runs.isError ? (
          <ErrorNotice
            message={messageOf(runs.error)}
            retry={() => void runs.refetch()}
          />
        ) : !sorted.length ? (
          <p className="evaluation-empty">尚未运行对照评测。</p>
        ) : (
          <>
            <label className="evaluation-select">
              评测运行
              <select
                value={selectedId}
                onChange={(event) => setSelected(event.target.value)}
              >
                {sorted.map((run) => (
                  <option key={run.id} value={run.id}>
                    {formatDate(run.startedAt, true)} ·{" "}
                    {run.completedAt ? "已结束" : "进行中"}
                  </option>
                ))}
              </select>
            </label>
            {selectedId && (
              <EvaluationPanel strategy={strategy} runId={selectedId} />
            )}
          </>
        ))}
      <Modal
        open={confirm}
        onOpenChange={setConfirm}
        title="发起对照评测"
        description="使用固定任务，将候选策略与当前策略进行比较。"
      >
        <p className="evaluation-launch-note">
          此次评测会创建 24 对任务，共 48
          次真实研究，并使用当前账号的研究服务。执行进度与未通过条件将保存在策略记录中。
        </p>
        {launch.isError && <ErrorNotice message={messageOf(launch.error)} />}
        <footer className="form-actions">
          <button
            type="button"
            className="button button-quiet"
            onClick={() => setConfirm(false)}
            disabled={launch.isPending}
          >
            取消
          </button>
          <button
            type="button"
            className="button button-primary"
            onClick={() => launch.mutate()}
            disabled={launch.isPending}
          >
            {launch.isPending && <LoaderCircle size={15} className="spin" />}
            {launch.isPending ? "正在创建评测…" : "开始对照评测"}
          </button>
        </footer>
      </Modal>
    </section>
  );
}

function EvaluationPanel({
  strategy,
  runId,
}: {
  strategy: StrategyVersion;
  runId: string;
}) {
  const client = useQueryClient();
  const query = useQuery({
    queryKey: ["evaluation", runId],
    queryFn: () => api.evaluation(runId),
    refetchInterval: (result) =>
      result.state.data?.run.completedAt ? false : 5_000,
  });
  const activate = useMutation({
    mutationFn: () => api.activateStrategy(strategy.id, runId),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["strategies"] });
      void client.invalidateQueries({ queryKey: ["evaluation", runId] });
      toast.success("已启用候选策略");
    },
  });
  if (query.isPending) return <Loading label="正在读取实际任务进度…" />;
  if (query.isError)
    return (
      <ErrorNotice
        message={messageOf(query.error)}
        retry={() => void query.refetch()}
      />
    );
  const { run, eligibility, statuses } = query.data;
  const progress = evaluationProgress(query.data);
  const statusMap = new Map(statuses.map((item) => [item.id, item.status]));
  return (
    <div className="evaluation-panel">
      <div className="evaluation-progress">
        <div>
          <strong>{run.completedAt ? "评测已结束" : "对照评测进行中"}</strong>
          <span>
            已结束 {progress.settled} / {progress.total} 次研究
          </span>
        </div>
        <progress
          max={Math.max(progress.total, 1)}
          value={progress.settled}
          aria-label="实际评测进度"
        />
        <p>
          完成 {progress.completed} · 失败或取消 {progress.stopped} · 等待或中断{" "}
          {progress.waiting}
        </p>
      </div>
      <dl className="evaluation-metadata">
        <div>
          <dt>任务集</dt>
          <dd>{run.tasksetVersion}</dd>
        </div>
        <div>
          <dt>对照策略</dt>
          <dd>{run.baselineStrategyId}</dd>
        </div>
        <div>
          <dt>研究 / 评审模型</dt>
          <dd>
            {run.generationModel} / {run.reviewerModel}
          </dd>
        </div>
        <div>
          <dt>预算上限</dt>
          <dd>
            {run.budget.maxToolCalls} 次工具调用 ·{" "}
            {run.budget.maxTokens.toLocaleString()} tokens ·{" "}
            {run.budget.maxRevisions} 次修订
          </dd>
        </div>
      </dl>
      <div className="evaluation-summary">
        <p>
          有效配对 {eligibility.summary.validatedPairs} /{" "}
          {eligibility.summary.expectedPairs}
        </p>
        <div className="markdown-table">
          <table>
            <thead>
              <tr>
                <th>任务分区</th>
                <th>配对数</th>
                <th>对照均分</th>
                <th>候选均分</th>
                <th>平均变化</th>
              </tr>
            </thead>
            <tbody>
              {(["dev", "heldout"] as const).map((split) => {
                const value = eligibility.summary[split];
                return (
                  <tr key={split}>
                    <td>{split === "dev" ? "开发集" : "留出集"}</td>
                    <td>{value.pairs}</td>
                    <td>{number(value.baselineMean)}</td>
                    <td>{number(value.candidateMean)}</td>
                    <td>
                      {value.meanGain !== null && value.meanGain > 0 ? "+" : ""}
                      {number(value.meanGain)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="evaluation-interpretation">
          {eligibility.summary.interpretation}
        </p>
      </div>
      {eligibility.reasons.length > 0 && (
        <div className="eligibility-reasons">
          <h4>{run.completedAt ? "未满足的启用条件" : "仍需满足的启用条件"}</h4>
          <ul>
            {eligibility.reasons.slice(0, 5).map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
          {eligibility.reasons.length > 5 && (
            <details>
              <summary>查看其余 {eligibility.reasons.length - 5} 项</summary>
              <ul>
                {eligibility.reasons.slice(5).map((reason) => (
                  <li key={reason}>{reason}</li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}
      {activate.isError && <ErrorNotice message={messageOf(activate.error)} />}
      {strategy.status === "candidate" && (
        <div className="activation-action">
          <button
            type="button"
            className="button button-primary"
            disabled={!eligibility.eligible || activate.isPending}
            onClick={() => activate.mutate()}
          >
            {activate.isPending ? (
              <LoaderCircle size={15} className="spin" />
            ) : (
              <CheckCircle2 size={15} />
            )}
            启用此候选策略
          </button>
          <span>
            {eligibility.eligible
              ? "服务端检查已通过，等待启用。"
              : "须满足全部启用条件。"}
          </span>
        </div>
      )}
      <details className="strategy-details">
        <summary>查看 {run.pairs.length} 对实际研究任务</summary>
        <div className="evaluation-task-pairs">
          {run.pairs.map((pair) => (
            <div key={pair.definitionId}>
              <span>
                {pair.definitionId}
                <small>{pair.split === "dev" ? "开发集" : "留出集"}</small>
              </span>
              <Link to={`/research/${pair.baselineTaskId}`}>
                对照 ·{" "}
                {taskLabel(statusMap.get(pair.baselineTaskId) ?? "missing")}
              </Link>
              <Link to={`/research/${pair.candidateTaskId}`}>
                候选 ·{" "}
                {taskLabel(statusMap.get(pair.candidateTaskId) ?? "missing")}
              </Link>
            </div>
          ))}
        </div>
      </details>
    </div>
  );
}
