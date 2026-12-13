import type {
  ConsensusSnapshot,
  Evidence,
  ResearchBundle,
} from "./result-model";
import { Empty, EvidenceRefs, Markdown } from "./result-components";
import { formatDate, stanceLabels } from "./result-model";

type Props = {
  bundle: ResearchBundle;
  openEvidence: (item: Evidence) => void;
};
type Position = ConsensusSnapshot["positions"][number];
const stances = ["supports", "opposes", "uncertain"] as const;
const percentage = new Intl.NumberFormat("zh-CN", {
  style: "percent",
  maximumFractionDigits: 1,
});
function actorKey(actor: string) {
  return actor
    .normalize("NFKC")
    .trim()
    .replace(/\s+/gu, " ")
    .toLocaleLowerCase("en-US");
}
function splitPositions(positions: Position[]) {
  const subjects = new Map<string, Position[]>();
  const legacy: Position[] = [];
  for (const position of positions) {
    // Frozen positions already carry the canonical subject; never infer one from claims.
    const subject = position.subject
      ?.normalize("NFKC")
      .trim()
      .replace(/\s+/gu, " ");
    if (!subject) {
      legacy.push(position);
      continue;
    }
    const group = subjects.get(subject) ?? [];
    group.push(position);
    subjects.set(subject, group);
  }
  return { subjects, legacy };
}
function PositionRows({
  positions,
  bundle,
  openEvidence,
}: Props & { positions: Position[] }) {
  return (
    <div className="position-list">
      {positions.map((position) => (
        <section
          className="position-row"
          key={`${position.label}-${position.claimIds.join(",")}`}
        >
          <span className={`stance-label stance-${position.stance}`}>
            {stanceLabels[position.stance]}
          </span>
          <div>
            <h4>{position.label}</h4>
            <p className="position-actors">
              {position.actors.join("、") || "尚未列明观点持有人"}
            </p>
            {position.claimIds.map((id) => {
              const claim = bundle.claims.find((item) => item.id === id);
              if (!claim) return null;
              return (
                <details className="claim-detail" key={id}>
                  <summary>
                    {claim.actor}：{claim.statement}
                  </summary>
                  {claim.quote && <blockquote>{claim.quote}</blockquote>}
                  <dl className="claim-fields">
                    <div className="claim-subject">
                      <dt>命题</dt>
                      <dd>{claim.subject || "未记录"}</dd>
                    </div>
                    {claim.period && (
                      <div>
                        <dt>期间</dt>
                        <dd>{claim.period}</dd>
                      </div>
                    )}
                    {claim.metric && (
                      <div>
                        <dt>指标</dt>
                        <dd>
                          {claim.metric}
                          {claim.value !== null
                            ? ` · ${claim.value} ${claim.unit ?? ""}`
                            : ""}
                        </dd>
                      </div>
                    )}
                  </dl>
                  <EvidenceRefs
                    ids={claim.evidenceIds}
                    evidence={bundle.evidence}
                    open={openEvidence}
                  />
                </details>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
}
function SubjectPositions({
  subject,
  positions,
  bundle,
  openEvidence,
}: Props & { subject: string; positions: Position[] }) {
  const actorsByStance = new Map(
    stances.map((stance) => [
      stance,
      new Set(
        positions
          .filter((position) => position.stance === stance)
          .flatMap((position) => position.actors.map(actorKey).filter(Boolean)),
      ),
    ]),
  );
  const actorCount = new Set(
    [...actorsByStance.values()].flatMap((actors) => [...actors]),
  ).size;
  const overlapping =
    [...actorsByStance.values()].reduce(
      (count, actors) => count + actors.size,
      0,
    ) > actorCount;
  return (
    <section className="consensus-subject" aria-label={subject}>
      <header>
        <span className="eyebrow">研究命题</span>
        <h3>{subject}</h3>
        <p className="subject-denominator">已记录主体：{actorCount} 个</p>
        <p className="subject-scope">统计分母仅包含本命题已记录立场的主体。</p>
      </header>
      <ul className="stance-distribution" aria-label="本命题立场分布">
        {stances.map((stance) => {
          const count = actorsByStance.get(stance)?.size ?? 0;
          return (
            <li key={stance}>
              <span className={`stance-label stance-${stance}`}>
                {stanceLabels[stance]}
              </span>
              <span>
                {count} 个
                {actorCount > 0 && !overlapping
                  ? `（${percentage.format(count / actorCount)}）`
                  : ""}
              </span>
            </li>
          );
        })}
      </ul>
      {overlapping && (
        <p className="consensus-count-note">
          同一主体在本命题的多个立场中重复出现，当前只展示已记录数量，比例需要复核。
        </p>
      )}
      <PositionRows
        positions={positions}
        bundle={bundle}
        openEvidence={openEvidence}
      />
    </section>
  );
}
export function ConsensusView({ bundle, openEvidence }: Props) {
  if (!bundle.consensus.length)
    return (
      <Empty title="尚未形成共识画像">
        初始样本整理完成后，这里将展示观点分布、取样规则和适用范围。
      </Empty>
    );
  return (
    <div className="tab-page">
      {[...bundle.consensus]
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
        .map((snapshot, index) => {
          const { subjects, legacy } = splitPositions(snapshot.positions);
          const hasLegacy = legacy.length > 0;
          const summary = (
            <Markdown
              text={snapshot.summary}
              evidence={bundle.evidence}
              onEvidence={openEvidence}
              figures={snapshot.figures ?? []}
            />
          );
          return (
            <article key={snapshot.id} className="consensus-section">
              <header className="content-heading">
                <div>
                  <span className="eyebrow">
                    {index === 0 ? "最新共识快照" : "历史共识快照"}
                  </span>
                  <h2>{snapshot.question}</h2>
                  <p>
                    信息截止 {formatDate(snapshot.asOf, true)} · 建立于{" "}
                    {formatDate(snapshot.createdAt, true)}
                  </p>
                </div>
              </header>
              <section className="sampling-note">
                <h3>取样范围</h3>
                <p>{snapshot.samplingRules}</p>
              </section>
              {hasLegacy ? (
                <section
                  className="legacy-consensus-note"
                  aria-label="历史统计说明"
                >
                  <h3>历史记录未按命题分别统计</h3>
                  <p>下方保留当时的原始条目。展开论断可以查看它所属的命题。</p>
                  <details>
                    <summary>历史快照原文</summary>
                    {summary}
                  </details>
                </section>
              ) : (
                summary
              )}
              {[...subjects].map(([subject, positions]) => (
                <SubjectPositions
                  key={subject}
                  subject={subject}
                  positions={positions}
                  bundle={bundle}
                  openEvidence={openEvidence}
                />
              ))}
              {hasLegacy && (
                <section
                  className="legacy-consensus-positions"
                  aria-label="未分命题的原始条目"
                >
                  <h3>未分命题的原始条目</h3>
                  <PositionRows
                    positions={legacy}
                    bundle={bundle}
                    openEvidence={openEvidence}
                  />
                </section>
              )}
              {snapshot.limitations.length > 0 && (
                <section className="limitations">
                  <h3>共识画像的限制</h3>
                  <ul>
                    {[...new Set(snapshot.limitations)].map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                </section>
              )}
              <EvidenceRefs
                ids={snapshot.evidenceIds}
                evidence={bundle.evidence}
                open={openEvidence}
                label="采样证据"
              />
            </article>
          );
        })}
    </div>
  );
}
