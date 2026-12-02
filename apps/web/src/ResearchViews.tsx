import type { Evidence, ResearchBundle } from "@consensus/contracts";
import { ArrowUpRight, Search } from "lucide-react";
import { useMemo, useState } from "react";
import { Empty, EvidenceRefs, Markdown } from "./components";
import { formatDate, hypothesisLabels } from "./model";
import { ResearchNotebook } from "./ResearchNotebook";

export const retrospectiveReviewDescription =
  "本任务未事先登记核查标准；以下结果为对已保存报告的独立检查，不能作为通过原研究标准的证明。";

type ViewProps = {
  bundle: ResearchBundle;
  openEvidence: (item: Evidence) => void;
};

export function EvidenceView({ bundle, openEvidence }: ViewProps) {
  const [search, setSearch] = useState("");
  const [scope, setScope] = useState("all");
  const rows = useMemo(
    () =>
      bundle.evidence.filter(
        (item) =>
          `${item.title} ${item.publisher} ${item.excerpt}`
            .toLocaleLowerCase()
            .includes(search.toLocaleLowerCase()) &&
          (scope === "all" ||
            (scope === "directed" ? item.directed : !item.directed)),
      ),
    [bundle.evidence, search, scope],
  );
  const groups = new Set(
    bundle.evidence.map((item) => item.sourceGroup).filter(Boolean),
  );
  return (
    <div className="tab-page">
      <header className="content-heading">
        <div>
          <h2>公开证据</h2>
          <p>
            {bundle.evidence.length} 条资料 · {groups.size} 个来源分组
          </p>
        </div>
      </header>
      <details className="research-record-details research-evidence-notebook">
        <summary>调查记录与研究覆盖</summary>
        <ResearchNotebook
          taskId={bundle.task.id}
          evidence={bundle.evidence}
          openEvidence={openEvidence}
          active={bundle.task.status === "running"}
          mode="research"
        />
      </details>
      <div className="list-toolbar">
        <label className="search-field">
          <Search size={16} />
          <span className="sr-only">搜索证据</span>
          <input
            placeholder="搜索标题、发布者或摘录"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>
        <label className="filter-select">
          <span className="sr-only">证据用途筛选</span>
          <select
            value={scope}
            onChange={(event) => setScope(event.target.value)}
          >
            <option value="all">全部资料</option>
            <option value="initial">初始采样</option>
            <option value="directed">定向检索</option>
          </select>
        </label>
      </div>
      {!rows.length ? (
        <Empty
          title={bundle.evidence.length ? "没有匹配的证据" : "尚未收集证据"}
        >
          {bundle.evidence.length
            ? "调整关键词或筛选条件。"
            : "已收集的资料会保留来源、时间与原文。"}
        </Empty>
      ) : (
        <div className="evidence-list">
          {rows.map((item) => (
            <button
              type="button"
              key={item.id}
              className="evidence-row"
              onClick={() => openEvidence(item)}
            >
              <span className="evidence-number">
                {String(
                  bundle.evidence.findIndex((source) => source.id === item.id) +
                    1,
                ).padStart(2, "0")}
              </span>
              <div className="evidence-row-body">
                <div className="evidence-row-meta">
                  <span>{item.publisher || "未标注发布者"}</span>
                  <span>{item.kind.toUpperCase()}</span>
                  <span>{item.directed ? "定向检索" : "初始采样"}</span>
                </div>
                <h3>{item.title}</h3>
                {item.excerpt && <p>{item.excerpt}</p>}
                <span className="row-meta">
                  发布 {formatDate(item.publishedAt)} · 读取{" "}
                  {formatDate(item.retrievedAt, true)}
                </span>
              </div>
              <ArrowUpRight size={16} />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export { ConsensusView } from "./ConsensusView";

export function HypothesesView({ bundle, openEvidence }: ViewProps) {
  if (!bundle.hypotheses.length)
    return (
      <Empty title="尚无待验证判断">
        每条判断将说明与共识的差异、证据、验证日期和证伪条件。
      </Empty>
    );
  return (
    <div className="tab-page">
      <header className="content-heading">
        <div>
          <h2>非共识判断</h2>
          <p>分别查看支持依据、相反证据和未来可检查的结果。</p>
        </div>
      </header>
      <div className="hypothesis-list">
        {bundle.hypotheses.map((item, index) => (
          <article className="hypothesis-item" key={item.id}>
            <header>
              <span className="item-index">
                {String(index + 1).padStart(2, "0")}
              </span>
              <div>
                <h3>{item.title}</h3>
                <span className="small-tag">
                  {hypothesisLabels[item.status]}
                </span>
              </div>
              <div className="probability">
                <span>
                  {item.probability === null
                    ? "—"
                    : `${Math.round(item.probability * 100)}%`}
                </span>
                <small>
                  {item.probability === null ? "未给出概率" : "预测概率"}
                </small>
              </div>
            </header>
            <Markdown
              text={item.statement}
              evidence={bundle.evidence}
              onEvidence={openEvidence}
            />
            <dl className="hypothesis-fields">
              <div>
                <dt>与共识的差异</dt>
                <dd>{item.divergence}</dd>
              </div>
              <div>
                <dt>作用机制</dt>
                <dd>{item.mechanism}</dd>
              </div>
              <div>
                <dt>预测结果</dt>
                <dd>{item.prediction}</dd>
              </div>
              <div className="falsifier-field">
                <dt>证伪条件</dt>
                <dd>{item.falsifier}</dd>
              </div>
              <div>
                <dt>验证日期</dt>
                <dd>{formatDate(item.resolutionDate)}</dd>
              </div>
              {item.counterEvidenceSearch && (
                <div>
                  <dt>相反证据的检索记录</dt>
                  <dd>{item.counterEvidenceSearch}</dd>
                </div>
              )}
              {item.resolution && (
                <div>
                  <dt>到期验证结果</dt>
                  <dd>
                    {
                      {
                        confirmed: "预测得到证实",
                        refuted: "预测被否定",
                        inconclusive: "结果尚不充分",
                      }[item.resolution.verdict]
                    }{" "}
                    · {formatDate(item.resolution.resolvedAt, true)}
                    <blockquote>{item.resolution.quote}</blockquote>
                    <EvidenceRefs
                      ids={item.resolution.evidenceIds}
                      evidence={bundle.evidence}
                      open={openEvidence}
                      label="结果依据"
                    />
                  </dd>
                </div>
              )}
              {item.outcome && (
                <div>
                  <dt>已记录结果</dt>
                  <dd>{item.outcome}</dd>
                </div>
              )}
            </dl>
            <EvidenceRefs
              ids={item.evidenceIds}
              evidence={bundle.evidence}
              open={openEvidence}
              label="支持依据"
            />
            <EvidenceRefs
              ids={item.counterEvidenceIds}
              evidence={bundle.evidence}
              open={openEvidence}
              label="相反证据"
            />
          </article>
        ))}
      </div>
    </div>
  );
}

export function RevisionsView({ bundle, openEvidence }: ViewProps) {
  const latestAssessment = [...bundle.assessments].sort(
    (left, right) =>
      right.revision - left.revision ||
      Date.parse(right.createdAt) - Date.parse(left.createdAt),
  )[0];
  const retrospective = latestAssessment?.provenance?.mode === "retrospective";
  const totalScore = latestAssessment
    ? latestAssessment.dimensions.reduce(
        (sum, dimension) => sum + dimension.score,
        0,
      )
    : null;
  const maxScore = latestAssessment
    ? latestAssessment.dimensions.length * 4
    : 0;
  return (
    <div className="tab-page">
      <header className="content-heading">
        <div>
          <h2>研究质量评估</h2>
          <p>
            {retrospective
              ? retrospectiveReviewDescription
              : "质量评估检查研究中的证据、共识、判断、时间口径、引用和独立评审是否满足当前研究标准。"}
          </p>
        </div>
      </header>

      <ResearchNotebook
        taskId={bundle.task.id}
        evidence={bundle.evidence}
        openEvidence={openEvidence}
        active={bundle.task.status === "running"}
        mode="audits"
      />
      {bundle.criteria.map((version) => (
        <section className="frozen-criteria" key={version.id}>
          <h3>任务评价标准 · 版本 {version.version}</h3>
          <p>
            {version.frozenAt
              ? `固定于 ${formatDate(version.frozenAt, true)}`
              : "尚未固定"}{" "}
            · 创建于 {formatDate(version.createdAt, true)}
          </p>
          <details className="strategy-details">
            <summary>查看 {version.criteria.length} 项标准</summary>
            {version.criteria.map((criterion) => (
              <div className="task-criterion" key={criterion.id}>
                <h4>
                  {criterion.description}
                  {criterion.required && (
                    <span className="small-tag">必要条件</span>
                  )}
                </h4>
                <p>验证方法：{criterion.verification}</p>
                {criterion.evidenceIds && criterion.evidenceIds.length > 0 && (
                  <EvidenceRefs
                    ids={criterion.evidenceIds}
                    evidence={bundle.evidence}
                    open={openEvidence}
                  />
                )}
              </div>
            ))}
          </details>
        </section>
      ))}
      {!bundle.assessments.length ? (
        <Empty title="尚无评审记录">
          程序检查与独立评审完成后，会在这里保留结果和修改依据。
        </Empty>
      ) : (
        <div className="assessment-list">
          {latestAssessment && (
            <section className="assessment-summary">
              <div>
                <span className="eyebrow">当前总分</span>
                <strong>
                  {totalScore} / {maxScore}
                </strong>
              </div>
              <div>
                <span className="eyebrow">最新检查</span>
                <strong>
                  {retrospective
                    ? "诊断记录"
                    : latestAssessment.passed
                      ? "通过"
                      : "需要修改"}
                </strong>
              </div>
              <div>
                <span className="eyebrow">检查方式</span>
                <strong>
                  {retrospective
                    ? "独立诊断"
                    : latestAssessment.kind === "independent"
                      ? "独立评审"
                      : "程序检查"}
                </strong>
              </div>
              <div>
                <span className="eyebrow">标准版本</span>
                <strong>{latestAssessment.rubricVersion}</strong>
              </div>
            </section>
          )}
          <h3 className="assessment-history-title">历史检查记录</h3>
          {[...bundle.assessments]
            .sort(
              (a, b) =>
                b.revision - a.revision ||
                Date.parse(b.createdAt) - Date.parse(a.createdAt),
            )
            .map((assessment) => (
              <article className="assessment" key={assessment.id}>
                <header>
                  <div>
                    <h3>
                      研究版本 {assessment.revision}
                      <span>
                        {assessment.provenance?.mode === "retrospective"
                          ? "独立诊断"
                          : assessment.kind === "independent"
                            ? "独立评审"
                            : "程序检查"}
                      </span>
                    </h3>
                    <p>
                      {formatDate(assessment.createdAt, true)} · 评价规则{" "}
                      {assessment.rubricVersion}
                    </p>
                  </div>
                  <span
                    className={`small-tag ${assessment.passed && assessment.provenance?.mode !== "retrospective" ? "tag-accent" : "tag-warning"}`}
                  >
                    {assessment.provenance?.mode === "retrospective"
                      ? "诊断记录"
                      : assessment.passed
                        ? "检查通过"
                        : "需要改进"}
                  </span>
                </header>
                {assessment.provenance?.mode === "retrospective" && (
                  <p>{retrospectiveReviewDescription}</p>
                )}
                {assessment.dimensions.length > 0 && (
                  <div className="dimension-table">
                    {assessment.dimensions.map((dimension) => (
                      <div className="dimension-row" key={dimension.key}>
                        <span>{dimension.label}</span>
                        <div className="dimension-score">
                          <meter
                            min={0}
                            max={4}
                            value={dimension.score}
                            aria-label={`${dimension.label}，${dimension.score}分，满分4分`}
                          />
                          <strong>
                            {dimension.score}
                            <span> / 4</span>
                          </strong>
                        </div>
                        <p>{dimension.reason}</p>
                      </div>
                    ))}
                  </div>
                )}
                {assessment.findings.length > 0 && (
                  <section className="assessment-findings">
                    <h4>发现的问题</h4>
                    {assessment.findings.map((finding) => (
                      <div
                        className={`finding finding-${finding.severity}`}
                        key={`${finding.code}-${finding.message}-${finding.evidenceIds.join(",")}`}
                      >
                        <span className="small-tag">
                          {
                            { error: "错误", warning: "待检查", info: "记录" }[
                              finding.severity
                            ]
                          }
                        </span>
                        <div>
                          <p>{finding.message}</p>
                          {finding.evidenceIds.length > 0 && (
                            <EvidenceRefs
                              ids={finding.evidenceIds}
                              evidence={bundle.evidence}
                              open={openEvidence}
                            />
                          )}
                        </div>
                      </div>
                    ))}
                  </section>
                )}
                {assessment.suggestedActions.length > 0 && (
                  <section className="assessment-actions">
                    <h4>建议修改</h4>
                    <ul>
                      {[...new Set(assessment.suggestedActions)].map(
                        (action) => (
                          <li key={action}>{action}</li>
                        ),
                      )}
                    </ul>
                  </section>
                )}
                {assessment.provenance && (
                  <details className="technical-details">
                    <summary>
                      {assessment.provenance.mode === "retrospective"
                        ? "独立诊断来源"
                        : "独立评审来源"}
                    </summary>
                    <dl>
                      <dt>评审模型</dt>
                      <dd>{assessment.provenance.reviewerModel}</dd>
                      <dt>上下文隔离</dt>
                      <dd>
                        {assessment.provenance.isolated
                          ? "使用独立上下文"
                          : "未记录独立上下文"}
                      </dd>
                      <dt>材料指纹</dt>
                      <dd>{assessment.provenance.contextHash}</dd>
                    </dl>
                  </details>
                )}
                {assessment.criteria.length > 0 && (
                  <details className="strategy-details">
                    <summary>本次评价条件</summary>
                    <ul>
                      {[...new Set(assessment.criteria)].map((criterion) => (
                        <li key={criterion}>{criterion}</li>
                      ))}
                    </ul>
                  </details>
                )}
              </article>
            ))}
        </div>
      )}
    </div>
  );
}
