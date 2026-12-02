import type {
  ArtifactSelection,
  ConversationState,
  Evidence,
  ResearchBundle,
  ResearchDelivery,
} from "@consensus/contracts";
import {
  AlertCircle,
  ArrowUpRight,
  CheckCheck,
  CircleCheck,
  FileText,
  ListChecks,
  Search,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Empty, Markdown } from "./components";
import { artifactLabels } from "./conversation";
import { formatDate } from "./model";
import {
  ConsensusView,
  EvidenceView,
  HypothesesView,
  RevisionsView,
  retrospectiveReviewDescription,
} from "./ResearchViews";

export type ArtifactTarget =
  | "overview"
  | "report"
  | "consensus"
  | "hypotheses"
  | "evidence"
  | "revisions"
  | `delivery:${string}`;
export type SelectionRequest = {
  selection: ArtifactSelection;
  instruction: string;
  title: string;
};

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

function Overview({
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
  const latestDelivery = [...(conversation?.deliveries ?? [])].sort(
    (left, right) => right.version - left.version,
  )[0];
  const latestConsensus = [...bundle.consensus].sort(
    (left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt),
  )[0];
  const latestHypothesis = bundle.hypotheses.at(-1);
  const publisherCount = new Set(
    bundle.evidence.map((item) => item.publisher).filter(Boolean),
  ).size;
  const conclusion = reportSummary(bundle.task.reportMarkdown);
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
  ]);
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
            {bundle.evidence.length} 条证据 · {publisherCount} 个独立发布主体 ·{" "}
            {usedEvidenceIds.size} 条已引用 ·{" "}
            {Math.max(bundle.evidence.length - usedEvidenceIds.size, 0)}{" "}
            条已保存未引用
          </p>
          <div className="overview-breakdown">
            <span>
              初始采样 {bundle.evidence.filter((item) => !item.directed).length}
            </span>
            <span>
              定向查证 {bundle.evidence.filter((item) => item.directed).length}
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
              <span className="eyebrow">市场画像</span>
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
                {consensusActors.size} 个独立主体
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
                {latestAssessment.dimensions.reduce(
                  (sum, dimension) => sum + dimension.score,
                  0,
                )}{" "}
                / {latestAssessment.dimensions.length * 4 || 24} 分 ·{" "}
                {retrospective
                  ? "独立诊断"
                  : assessmentLabel(latestAssessment.passed)}
              </strong>
              <p className="overview-muted">
                {retrospective
                  ? "独立诊断"
                  : latestAssessment.kind === "independent"
                    ? "独立核查"
                    : "规则核查"}{" "}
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
                    {dimension.label} {dimension.score}/4
                  </span>
                ))}
              </div>
            </>
          ) : (
            <p className="overview-muted">
              报告完成后会在这里显示证据完整性、共识质量和判断可验证性的检查结果。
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

export function ResearchArtifacts({
  target,
  bundle,
  conversation,
  open,
  close,
  openEvidence,
  onSelection,
}: {
  target: ArtifactTarget;
  bundle: ResearchBundle;
  conversation?: ConversationState;
  open: (target: ArtifactTarget) => void;
  close: () => void;
  openEvidence: (evidence: Evidence) => void;
  onSelection: (request: SelectionRequest) => void;
}) {
  const delivery =
    target === "report"
      ? conversation?.deliveries
          .filter(
            (item) =>
              item.kind === "report" &&
              item.contentMarkdown === bundle.task.reportMarkdown,
          )
          .at(-1)
      : target.startsWith("delivery:")
        ? conversation?.deliveries.find((item) => item.id === target.slice(9))
        : undefined;
  const title =
    target === "overview"
      ? "研究总览"
      : (delivery?.title ??
        views.find((item) => item.id === target)?.title ??
        "研究成果");
  const content = useRef<HTMLDivElement>(null);
  const selectionKey = `${target}:${delivery?.id}:${delivery?.version}`;
  const [selectionValue, setSelectionValue] = useState({
    key: selectionKey,
    text: "",
  });
  const selected =
    selectionValue.key === selectionKey ? selectionValue.text : "";
  useEffect(() => {
    const capture = () => {
      const selection = window.getSelection();
      if (
        selection &&
        content.current?.contains(selection.anchorNode) &&
        content.current.contains(selection.focusNode)
      ) {
        const text = selection.toString().trim();
        setSelectionValue({
          key: selectionKey,
          text: text.length <= 12000 ? text : "",
        });
      }
    };
    document.addEventListener("selectionchange", capture);
    return () => document.removeEventListener("selectionchange", capture);
  }, [selectionKey]);
  const request = (instruction: string) => {
    if (!delivery || !selected) return;
    onSelection({
      selection: {
        artifactId: delivery.id,
        version: delivery.version,
        text: selected,
      },
      instruction,
      title: delivery.title,
    });
    setSelectionValue({ key: selectionKey, text: "" });
  };
  return (
    <aside className="artifact-panel" aria-label="研究成果">
      <header className="artifact-header">
        <div>
          <span className="eyebrow">研究成果</span>
          <h2>{title}</h2>
        </div>
        <button
          type="button"
          className="icon-button"
          onClick={close}
          aria-label="关闭成果面板"
        >
          <X size={19} />
        </button>
      </header>
      <nav className="artifact-navigation" aria-label="成果分类">
        <button
          type="button"
          aria-current={target === "overview" ? "page" : undefined}
          onClick={() => open("overview")}
        >
          研究总览
        </button>
        {views.map((view) => (
          <button
            type="button"
            key={view.id}
            aria-current={target === view.id ? "page" : undefined}
            onClick={() => open(view.id)}
          >
            {view.title}
          </button>
        ))}
      </nav>
      <div className="artifact-scroll" ref={content}>
        {target === "overview" && (
          <Overview bundle={bundle} conversation={conversation} open={open} />
        )}
        {target.startsWith("delivery:") &&
          (delivery ? (
            <article className="delivery-document">
              <header className="delivery-meta">
                <span>
                  {artifactLabels[delivery.kind]} · 版本 {delivery.version}
                </span>
                <time dateTime={delivery.createdAt}>
                  {formatDate(delivery.createdAt, true)}
                </time>
              </header>
              <p className="selection-help">
                选中一段内容，可以请助手解释、核查或修改。
              </p>
              <Markdown
                text={delivery.contentMarkdown}
                evidence={bundle.evidence}
                onEvidence={openEvidence}
              />
            </article>
          ) : (
            <Empty title="正在读取交付内容">
              若内容未出现，请刷新研究。历史交付始终指向原始版本。
            </Empty>
          ))}
        {target === "report" && (
          <article className="delivery-document">
            {bundle.task.reportMarkdown ? (
              <>
                <header className="delivery-meta">
                  <span>当前研究报告</span>
                  <time dateTime={bundle.task.updatedAt}>
                    更新于 {formatDate(bundle.task.updatedAt, true)}
                  </time>
                </header>
                {delivery && (
                  <p className="selection-help">
                    选中一段内容，可以请助手解释、核查或修改。
                  </p>
                )}
                {conversation?.deliveries.filter(
                  (item) => item.kind === "report",
                ).length ? (
                  <section className="report-history">
                    <h3>报告版本</h3>
                    <div className="delivery-list">
                      {[...(conversation?.deliveries ?? [])]
                        .filter((item) => item.kind === "report")
                        .sort((left, right) => right.version - left.version)
                        .map((item) => (
                          <div key={item.id}>
                            <DeliveryLink delivery={item} open={open} />
                            <p className="row-meta">
                              保存于 {formatDate(item.createdAt, true)} ·
                              信息截止 {formatDate(bundle.task.asOf)} ·{" "}
                              {item.evidenceIds.length} 条引用
                            </p>
                          </div>
                        ))}
                    </div>
                  </section>
                ) : null}
                <Markdown
                  text={bundle.task.reportMarkdown}
                  evidence={bundle.evidence}
                  onEvidence={openEvidence}
                />
              </>
            ) : (
              <Empty title="报告尚未生成">
                报告形成后，助手会在对话中给出摘要和阅读入口。
              </Empty>
            )}
          </article>
        )}
        {target === "consensus" && (
          <ConsensusView bundle={bundle} openEvidence={openEvidence} />
        )}
        {target === "hypotheses" && (
          <HypothesesView bundle={bundle} openEvidence={openEvidence} />
        )}
        {target === "evidence" && (
          <EvidenceView bundle={bundle} openEvidence={openEvidence} />
        )}
        {target === "revisions" && (
          <RevisionsView bundle={bundle} openEvidence={openEvidence} />
        )}
      </div>
      {delivery && selected && (
        <section className="selection-actions" aria-label="选中文字操作">
          <p>
            已选择 {selected.length} 个字符 · 版本 {delivery.version}
          </p>
          <div>
            <button
              type="button"
              className="button button-quiet"
              onClick={() => request("请解释选中内容的含义和推断依据。")}
            >
              解释
            </button>
            <button
              type="button"
              className="button button-quiet"
              onClick={() =>
                request(
                  "请核查选中内容的事实、来源和推断，说明需要修正的地方。",
                )
              }
            >
              <CheckCheck size={14} />
              核查
            </button>
            <button
              type="button"
              className="button button-primary"
              onClick={() => request("请修改选中内容。我的要求：")}
            >
              提出修改
            </button>
            <button
              type="button"
              className="icon-button"
              aria-label="取消文字选择"
              onClick={() => setSelectionValue({ key: selectionKey, text: "" })}
            >
              <X size={14} />
            </button>
          </div>
        </section>
      )}
    </aside>
  );
}
