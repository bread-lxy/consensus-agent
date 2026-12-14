import type {
  ConversationState,
  ResearchBundle,
  ResearchDelivery,
} from "./result-model";
import {
  AlertCircle,
  ArrowUpRight,
  CircleCheck,
  FileText,
  ListChecks,
  Search,
} from "lucide-react";
import { artifactLabels } from "./result-model";
import { formatDate } from "./result-model";
import { retrospectiveReviewDescription } from "./ResearchViews";

export type ArtifactTarget =
  | "overview"
  | "report"
  | "consensus"
  | "hypotheses"
  | "evidence"
  | "revisions"
  | `delivery:${string}`;
const views = [
  { id: "report", title: "报告与版本", detail: "结论、依据与研究边界" },
  { id: "evidence", title: "证据与来源", detail: "公开资料、原文与引用" },
  {
    id: "consensus",
    title: "主要观点与分歧",
    detail: "不同主体对同一命题的看法",
  },
  { id: "hypotheses", title: "待验证判断", detail: "偏离共识的依据与验证条件" },
  { id: "revisions", title: "核查结果", detail: "评审意见与待解决问题" },
] as const;

function reportSummary(markdown: string) {
  const text = markdown
    .replace(/^\s*#+\s*/gm, "")
    .replace(/\[evidence:[^\]]+\]/gi, "")
    .replace(/[*_`>[\]]/g, "")
    .replace(/\([^)]*\)/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > 220 ? `${text.slice(0, 220)}…` : text;
}

function assessmentLabel(passed: boolean) {
  return passed ? "核查通过" : "需要处理";
}

function phaseLabel(bundle: ResearchBundle) {
  const phase = bundle.task.phase.toLowerCase();
  const discussionPhases: Record<string, string> = { waiting_scope: "等待确定研究方向", waiting_focus: "等待选择验证重点", survey: "研究范围", evidence: "证据资料", verify: "待验证判断", report: "报告与核查", complete: "报告与核查" };
  if (discussionPhases[phase]) return discussionPhases[phase];
  if (
    bundle.task.reportMarkdown.trim() ||
    bundle.assessments.length > 0 ||
    bundle.task.status === "completed" ||
    bundle.task.status === "completed_with_gaps"
  )
    return "报告与核查";
  if (bundle.hypotheses.length > 0 || phase.includes("复核"))
    return "待验证判断";
  if (bundle.consensus.length > 0 || phase.includes("共识"))
    return "共识与分歧";
  if (
    bundle.evidence.length > 0 ||
    phase.includes("研究") ||
    phase.includes("采集")
  )
    return "证据资料";
  return "研究范围";
}

export function Overview({
  bundle,
  conversation,
  open,
}: {
  bundle: ResearchBundle;
  conversation?: ConversationState;
  open: (target: ArtifactTarget) => void;
}) {
  const latestAssessment = [...bundle.assessments].sort(
    (left, right) =>
      right.revision - left.revision ||
      Date.parse(right.createdAt) - Date.parse(left.createdAt),
  )[0];
  const retrospective = latestAssessment?.provenance?.mode === "retrospective";
  const latestDelivery = conversation?.deliveries.at(-1);
  const latestConsensus = [...bundle.consensus].sort(
    (left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt),
  )[0];
  const latestHypothesis = bundle.hypotheses.at(-1);
  const publisherCount = new Set(
    bundle.evidence.map((item) => item.publisher).filter(Boolean),
  ).size;
  const conclusion = reportSummary(bundle.task.reportMarkdown);
  const evidenceIds = new Set(bundle.evidence.map(item => item.id));
  const usedEvidenceIds = new Set([
    ...bundle.claims.flatMap((claim) => claim.evidenceIds),
    ...bundle.consensus.flatMap((snapshot) => snapshot.evidenceIds),
    ...bundle.hypotheses.flatMap((hypothesis) => [
      ...hypothesis.evidenceIds,
      ...hypothesis.counterEvidenceIds,
      ...(hypothesis.resolution?.evidenceIds ?? []),
    ]),
    ...bundle.assessments.flatMap((assessment) =>
      assessment.findings.flatMap((finding) => finding.evidenceIds),
    ),
    ...(conversation?.deliveries ?? []).flatMap(
      (delivery) => delivery.evidenceIds,
    ),
  ].filter(id => evidenceIds.has(id)));
  const stanceCounts = latestConsensus?.positions.reduce(
    (counts, position) => {
      counts[position.stance] += 1;
      return counts;
    },
    { supports: 0, opposes: 0, uncertain: 0 },
  ) ?? { supports: 0, opposes: 0, uncertain: 0 };
  const consensusActors = new Set(
    latestConsensus?.positions.flatMap((position) => position.actors) ?? [],
  );
  const hypothesisStatuses = bundle.hypotheses.reduce<Record<string, number>>(
    (counts, hypothesis) => {
      counts[hypothesis.status] = (counts[hypothesis.status] ?? 0) + 1;
      return counts;
    },
    {},
  );

  return (
    <div className="artifact-overview">
      <section className="overview-intro">
        <span className="eyebrow">研究总览</span>
        <h3>{bundle.task.title}</h3>
        <p>{bundle.task.question}</p>
        <div className="overview-meta">
          <span>信息截止 {formatDate(bundle.task.asOf, true)}</span>
          <span>当前阶段 {phaseLabel(bundle)}</span>
        </div>
      </section>

      <div className="overview-grid">
        <article className="overview-card overview-card-wide">
          <header>
            <div className="overview-card-icon">
              <FileText size={17} />
            </div>
            <div>
              <span className="eyebrow">研究结论</span>
              <h3>当前结论</h3>
            </div>
            <button
              type="button"
              className="text-link"
              onClick={() => open("report")}
            >
              查看报告 <ArrowUpRight size={14} />
            </button>
          </header>
          {conclusion ? (
            <p className="overview-conclusion">{conclusion}</p>
          ) : (
            <p className="overview-muted">
              报告还在形成中。你可以先查看证据与来源，了解研究已经覆盖的资料。
            </p>
          )}
        </article>

        <article className="overview-card">
          <header>
            <div className="overview-card-icon">
              <Search size={17} />
            </div>
            <div>
              <span className="eyebrow">材料覆盖</span>
              <h3>证据与来源</h3>
            </div>
            <button
              type="button"
              className="text-link"
              onClick={() => open("evidence")}
            >
              查看
            </button>
          </header>
          <strong className="overview-number">{bundle.evidence.length}</strong>
          <p className="overview-muted">
            {bundle.evidence.length} 条证据 · {publisherCount} 个已记录发布者 ·{" "}
            {usedEvidenceIds.size} 条已引用 ·{" "}
            {Math.max(bundle.evidence.length - usedEvidenceIds.size, 0)}{" "}
            条已保存未引用
          </p>
          <div className="overview-breakdown">
            <span>
              来源正文 {bundle.evidence.filter((item) => item.kind !== "search").length}
            </span>
            <span>
              搜索记录 {bundle.evidence.filter((item) => item.kind === "search").length}
            </span>
            <span>{bundle.claims.length} 条观点</span>
          </div>
        </article>

        <article className="overview-card">
          <header>
            <div className="overview-card-icon">
              <ListChecks size={17} />
            </div>
            <div>
              <span className="eyebrow">公开观点</span>
              <h3>主要观点与分歧</h3>
            </div>
            <button
              type="button"
              className="text-link"
              onClick={() => open("consensus")}
            >
              查看
            </button>
          </header>
          {latestConsensus ? (
            <>
              <strong className="overview-status is-good">
                已固定共识快照
              </strong>
              <p className="overview-muted">
                快照 {bundle.consensus.length} ·{" "}
                {latestConsensus.positions.length} 个命题 ·{" "}
                {consensusActors.size} 个已记录主体
              </p>
              <div className="overview-breakdown">
                <span>支持 {stanceCounts.supports}</span>
                <span>反对 {stanceCounts.opposes}</span>
                <span>未确定 {stanceCounts.uncertain}</span>
              </div>
            </>
          ) : (
            <p className="overview-muted">尚未固定共识快照。</p>
          )}
          {latestConsensus?.summary && (
            <p className="overview-card-summary">{latestConsensus.summary}</p>
          )}
        </article>

        <article className="overview-card">
          <header>
            <div className="overview-card-icon">
              <AlertCircle size={17} />
            </div>
            <div>
              <span className="eyebrow">非共识判断</span>
              <h3>待验证判断</h3>
            </div>
            <button
              type="button"
              className="text-link"
              onClick={() => open("hypotheses")}
            >
              查看
            </button>
          </header>
          <strong className="overview-number">
            {bundle.hypotheses.length}
          </strong>
          <p className="overview-muted">
            {latestHypothesis
              ? `最近判断：${latestHypothesis.title}`
              : "尚未形成待验证判断"}
          </p>
          {bundle.hypotheses.length > 0 && (
            <div className="overview-breakdown">
              <span>待验证 {hypothesisStatuses.pending ?? 0}</span>
              <span>已有支持 {hypothesisStatuses.supported ?? 0}</span>
              <span>已验证 {hypothesisStatuses.resolved ?? 0}</span>
            </div>
          )}
          {latestHypothesis && (
            <span className="overview-status">
              计划验证 {formatDate(latestHypothesis.resolutionDate, true)}
            </span>
          )}
        </article>

        <article className="overview-card">
          <header>
            <div className="overview-card-icon">
              {latestAssessment?.passed && !retrospective ? (
                <CircleCheck size={17} />
              ) : (
                <AlertCircle size={17} />
              )}
            </div>
            <div>
              <span className="eyebrow">研究质量评估</span>
              <h3>核查结果</h3>
            </div>
            <button
              type="button"
              className="text-link"
              onClick={() => open("revisions")}
            >
              查看
            </button>
          </header>
          {latestAssessment ? (
            <>
              <strong
                className={`overview-status ${latestAssessment.passed && !retrospective ? "is-good" : "is-warning"}`}
              >
                {latestAssessment.dimensions.length && latestAssessment.dimensions.every(item => item.score !== null) ? `${latestAssessment.dimensions.reduce((sum, item) => sum + (item.score ?? 0), 0)} / ${latestAssessment.dimensions.length * 4} 分` : "未提供完整评分"} ·{" "}
                {retrospective
                  ? "独立诊断"
                  : latestAssessment.passed === null ? "未判定" : assessmentLabel(latestAssessment.passed)}
              </strong>
              <p className="overview-muted">
                {retrospective
                  ? "独立诊断"
                  : latestAssessment.kind === "independent"
                    ? "独立核查"
                    : "Agent 自查"}{" "}
                · {latestAssessment.findings.length} 条检查记录 · 版本{" "}
                {latestAssessment.rubricVersion}
              </p>
              {retrospective && (
                <p className="overview-muted">
                  {retrospectiveReviewDescription}
                </p>
              )}
              <div className="overview-breakdown">
                {latestAssessment.dimensions.slice(0, 3).map((dimension) => (
                  <span key={dimension.key}>
                    {dimension.label} {dimension.score === null ? "未评分" : `${dimension.score}/4`}
                  </span>
                ))}
              </div>
            </>
          ) : (
            <p className="overview-muted">
              保存核查记录后会在这里显示已记录的问题与验证依据。
            </p>
          )}
        </article>
      </div>

      <section className="overview-deliveries">
        <div className="overview-section-heading">
          <div>
            <span className="eyebrow">可直接阅读</span>
            <h3>最新产物</h3>
          </div>
          {latestDelivery && (
            <span className="overview-muted">
              共 {conversation?.deliveries.length} 个版本
            </span>
          )}
        </div>
        {conversation?.deliveries.length ? (
          <div className="delivery-list">
            {[...conversation.deliveries]
              .reverse()
              .slice(0, 3)
              .map((item) => (
                <div key={item.id}>
                  <DeliveryLink delivery={item} open={open} />
                  <p>{item.summary}</p>
                </div>
              ))}
          </div>
        ) : (
          <p className="field-hint">
            阶段成果形成后，会同时出现在对话里和这里。
          </p>
        )}
      </section>

      <section className="artifact-directory-section">
        <div className="overview-section-heading">
          <div>
            <span className="eyebrow">按主题阅读</span>
            <h3>研究材料</h3>
          </div>
        </div>
        <div className="artifact-directory">
          {views.map((view) => (
            <button key={view.id} type="button" onClick={() => open(view.id)}>
              <span>
                <strong>{view.title}</strong>
                <small>{view.detail}</small>
              </span>
              <ArrowUpRight size={16} />
            </button>
          ))}
        </div>
      </section>
    </div>
  );
}

export function DeliveryLink({
  delivery,
  open,
}: {
  delivery: ResearchDelivery;
  open: (target: ArtifactTarget) => void;
}) {
  return (
    <button
      type="button"
      className="delivery-link"
      onClick={() => open(`delivery:${delivery.id}`)}
    >
      <FileText size={17} />
      <span>
        <strong>{delivery.title}</strong>
        <small>
          {artifactLabels[delivery.kind]} · 版本 {delivery.version}
        </small>
      </span>
      <ArrowUpRight size={16} />
    </button>
  );
}
