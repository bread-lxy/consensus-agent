import type {
  AgentRevision,
  EvolutionEvaluation,
  EvolutionOverview,
  EvolutionRun,
} from "@consensus/contracts";
import { Link } from "react-router-dom";
import { Empty, Markdown } from "./components";
import { formatDate } from "./model";

const revisionLabels: Record<AgentRevision["status"], string> = {
  baseline: "基线版本",
  candidate: "候选版本",
  accepted: "开发评测通过",
  rejected: "未通过评测",
  approved: "人工审核通过",
  retired: "历史版本",
};
const verdictLabels = {
  unverified: "尚未验证",
  supported: "观察结果支持",
  refuted: "观察结果否定",
  inconclusive: "结果不确定",
};
const number = (value: number) => new Intl.NumberFormat("zh-CN").format(value);
const score = (value: number | null) =>
  value === null ? "尚无结果" : value.toFixed(3);
export function Evaluation({
  evaluation,
}: {
  evaluation: EvolutionEvaluation | null;
}) {
  if (!evaluation)
    return <p className="evolution-empty-result">尚无完整评测结果。</p>;
  return (
    <div className="evolution-evaluation">
      <dl className="evolution-metrics">
        <div>
          <dt>已验证对照</dt>
          <dd>
            {evaluation.validatedPairs} / {evaluation.expectedPairs}
          </dd>
        </div>
        <div>
          <dt>基线均值</dt>
          <dd>{score(evaluation.baselineMean)}</dd>
        </div>
        <div>
          <dt>候选均值</dt>
          <dd>{score(evaluation.candidateMean)}</dd>
        </div>
        <div>
          <dt>均值变化</dt>
          <dd>{score(evaluation.meanGain)}</dd>
        </div>
      </dl>
      <p
        className={`evolution-verdict ${evaluation.eligible ? "is-eligible" : ""}`}
      >
        {evaluation.eligible ? "满足此项评测条件" : "尚未满足此项评测条件"}
      </p>
      {evaluation.reasons.length > 0 && (
        <ul className="evolution-reasons">
          {[...new Set(evaluation.reasons)].map((reason) => (
            <li key={reason}>{reason}</li>
          ))}
        </ul>
      )}
      {evaluation.interpretation && (
        <p className="field-hint">{evaluation.interpretation}</p>
      )}
      {Object.keys(evaluation.dimensionGains).length > 0 && (
        <details className="evolution-details">
          <summary>各维度变化</summary>
          <dl className="evolution-properties">
            {Object.entries(evaluation.dimensionGains).map(([name, gain]) => (
              <div key={name}>
                <dt>{name}</dt>
                <dd>{score(gain)}</dd>
              </div>
            ))}
          </dl>
        </details>
      )}
    </div>
  );
}
export function TaskPairs({
  pairs,
}: {
  pairs: EvolutionRun["candidates"][number]["pairs"];
}) {
  if (!pairs.length) return null;
  return (
    <details className="evolution-details">
      <summary>查看 {pairs.length} 组实际研究任务</summary>
      <ul className="evolution-task-pairs">
        {pairs.map((pair) => (
          <li key={`${pair.definitionId}-${pair.baselineTaskId}`}>
            <span>{pair.definitionId}</span>
            <Link to={`/research/${pair.baselineTaskId}`}>基线研究</Link>
            <Link to={`/research/${pair.candidateTaskId}`}>候选研究</Link>
          </li>
        ))}
      </ul>
    </details>
  );
}
export function Usage({ run }: { run: EvolutionRun }) {
  return (
    <dl className="evolution-metrics evolution-usage">
      <div>
        <dt>模型请求 / 上限</dt>
        <dd>
          {number(run.usage.modelRequests)}{" "}
          <small>/ {number(run.budget.maxModelRequests)}</small>
        </dd>
      </div>
      <div>
        <dt>Token / 上限</dt>
        <dd>
          {number(run.usage.tokens)}{" "}
          <small>/ {number(run.budget.maxTokens)}</small>
        </dd>
      </div>
      <div>
        <dt>工具调用 / 上限</dt>
        <dd>
          {number(run.usage.toolCalls)}{" "}
          <small>/ {number(run.budget.maxToolCalls)}</small>
        </dd>
      </div>
      <div>
        <dt>执行分钟 / 上限</dt>
        <dd>
          {(run.usage.elapsedMs / 60000).toFixed(1)}{" "}
          <small>/ {number(run.budget.maxWallTimeMinutes)}</small>
        </dd>
      </div>
    </dl>
  );
}

export function Versions({
  data,
  disabled,
  onAction,
}: {
  data: EvolutionOverview;
  disabled: boolean;
  onAction: (action: {
    kind: "activate" | "rollback";
    revision: AgentRevision;
  }) => void;
}) {
  if (!data.revisions.length)
    return (
      <Empty title="尚无演化版本">
        计划执行后，版本和修改内容会保存在这里。
      </Empty>
    );
  return (
    <section className="evolution-versions">
      {data.revisions.map((revision) => {
        const active = revision.id === data.activeRevisionId;
        const approved =
          revision.status === "approved" &&
          revision.approval?.contentHash === revision.contentHash;
        const rollback =
          !active &&
          (revision.status === "baseline" ||
            (revision.status === "retired" &&
              revision.approval?.contentHash === revision.contentHash));
        return (
          <article className="evolution-version" key={revision.id}>
            <header className="evolution-section-heading">
              <div>
                <span className="eyebrow">
                  第 {revision.generation} 代 ·{" "}
                  {formatDate(revision.createdAt, true)}
                </span>
                <h2>{revision.name}</h2>
              </div>
              <span className={`small-tag ${active ? "tag-accent" : ""}`}>
                {active ? "正在使用" : revisionLabels[revision.status]}
              </span>
            </header>
            <Markdown text={revision.rationale} />
            <ArtifactChanges
              revision={revision}
              parent={data.revisions.find(
                (item) => item.id === revision.parentId,
              )}
            />
            <details className="evolution-details">
              <summary>研究指令与版本记录</summary>
              <Markdown text={revision.instructions} />
              <dl className="evolution-properties">
                <div>
                  <dt>版本编号</dt>
                  <dd>{revision.id}</dd>
                </div>
                <div>
                  <dt>父版本</dt>
                  <dd>{revision.parentId ?? "无"}</dd>
                </div>
                <div>
                  <dt>内容指纹</dt>
                  <dd className="evolution-hash">{revision.contentHash}</dd>
                </div>
                <div>
                  <dt>官方基座提交</dt>
                  <dd className="evolution-hash">{revision.upstreamCommit}</dd>
                </div>
                {revision.approval && (
                  <div>
                    <dt>人工审核时间</dt>
                    <dd>{formatDate(revision.approval.approvedAt, true)}</dd>
                  </div>
                )}
              </dl>
            </details>
            {!active && (
              <div className="evolution-version-actions">
                {rollback ? (
                  <button
                    type="button"
                    className="button button-quiet"
                    disabled={disabled}
                    onClick={() => onAction({ kind: "rollback", revision })}
                  >
                    回退到此版本
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className="button button-primary"
                      disabled={disabled || !approved}
                      onClick={() => onAction({ kind: "activate", revision })}
                    >
                      启用此版本
                    </button>
                    {!approved && (
                      <span className="field-hint">
                        完成独立评测和人工审核后才可启用。
                      </span>
                    )}
                  </>
                )}
              </div>
            )}
          </article>
        );
      })}
    </section>
  );
}
export function ArtifactChanges({
  revision,
  parent,
}: {
  revision: AgentRevision;
  parent?: AgentRevision;
}) {
  const previous = new Map(
    parent?.artifacts.map((artifact) => [artifact.path, artifact.content]),
  );
  const current = new Map(
    revision.artifacts.map((artifact) => [artifact.path, artifact.content]),
  );
  const paths = [...new Set([...previous.keys(), ...current.keys()])];
  const changes = paths.filter(
    (path) => previous.get(path) !== current.get(path),
  );
  return (
    <details className="evolution-details evolution-changes">
      <summary>
        {parent
          ? `查看 ${changes.length} 项文件改动`
          : `查看 ${current.size} 项版本文件`}
      </summary>
      {(parent ? changes : paths).map((path) => (
        <details className="evolution-file" key={path}>
          <summary>
            <code>{path}</code>
            <span>
              {!parent
                ? "版本内容"
                : !current.has(path)
                  ? "删除"
                  : !previous.has(path)
                    ? "新增"
                    : "修改"}
            </span>
          </summary>
          <div className={`evolution-code ${parent ? "has-before" : ""}`}>
            {parent && (
              <div>
                <h4>修改前</h4>
                <pre>{previous.get(path) ?? "此文件尚不存在。"}</pre>
              </div>
            )}
            <div>
              <h4>{parent ? "修改后" : "内容"}</h4>
              <pre>{current.get(path) ?? "此文件已移除。"}</pre>
            </div>
          </div>
        </details>
      ))}
    </details>
  );
}
export function Experiences({ data }: { data: EvolutionOverview }) {
  if (!data.experiences.length)
    return (
      <Empty title="尚无可用经验">
        演化记录会保留问题、依据、改进假设与实际观察结果。
      </Empty>
    );
  return (
    <section className="evolution-experiences">
      {data.experiences.map((experience) => (
        <article className="evolution-experience" key={experience.id}>
          <header>
            <span className="small-tag">
              {verdictLabels[experience.verdict]}
            </span>
            <time dateTime={experience.createdAt}>
              {formatDate(experience.createdAt, true)}
            </time>
          </header>
          <h2>{experience.problem || "研究经历"}</h2>
          <dl className="evolution-properties">
            <div>
              <dt>改进假设</dt>
              <dd>{experience.hypothesis || "尚未提出"}</dd>
            </div>
            <div>
              <dt>观察结果</dt>
              <dd>{experience.observed || "尚无观察结果"}</dd>
            </div>
            <div>
              <dt>模型条件</dt>
              <dd>{experience.modelContext || "未记录"}</dd>
            </div>
          </dl>
          {experience.evidence.length > 0 && (
            <details className="evolution-details">
              <summary>查看 {experience.evidence.length} 项依据</summary>
              <ul className="evolution-evidence">
                {experience.evidence.map((evidence) => (
                  <li
                    key={`${evidence.taskId}-${evidence.reference}-${evidence.detail}`}
                  >
                    <Link to={`/research/${evidence.taskId}`}>
                      {evidence.reference || "查看研究任务"}
                    </Link>
                    <p>{evidence.detail}</p>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </article>
      ))}
    </section>
  );
}
