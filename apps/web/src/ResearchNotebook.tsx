import type { Evidence, EvidenceLocation } from "@consensus/contracts";
import { useQuery } from "@tanstack/react-query";
import { ExternalLink } from "lucide-react";
import { api } from "./api";
import { ErrorNotice, EvidenceRefs, Loading, Markdown } from "./components";
import { formatDate, messageOf } from "./model";
import type { Calculation, ClaimAudit, ResearchState } from "./researchTypes";
import "./research.css";

type Props = {
  taskId: string;
  evidence: Evidence[];
  openEvidence: (item: Evidence) => void;
  active?: boolean;
  mode: "research" | "audits";
};
const coverageLabels = {
  covered: "已覆盖",
  partial: "部分覆盖",
  missing: "尚未覆盖",
};
const dimensionLabels = {
  actor: "主体",
  region: "地区",
  period: "期间",
  source_type: "来源类别",
  proposition: "命题",
};
const purposeLabels = {
  sampling: "共识采样",
  directed: "定向查证",
  counter_evidence: "反证调查",
};
const verdictLabels = {
  supported: "依据充分",
  insufficient: "依据不足",
  contradicted: "与证据矛盾",
  uncertain: "尚未确定",
};
const operationLabels = {
  sum: "合计",
  mean: "均值",
  ratio: "比值",
  growth: "增长率",
  cagr: "复合增长率",
  dcf: "现金流折现",
};
const statusLabels: Record<string, string> = {
  running: "进行中",
  completed: "已完成",
  failed: "未完成",
  cancelled: "已取消",
  interrupted: "已中断",
};
function safeSourceUrl(value: string) {
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) ? url.href : undefined;
  } catch {
    return undefined;
  }
}
function Quotes({
  locations,
  evidence,
  openEvidence,
}: { locations: EvidenceLocation[] } & Pick<
  Props,
  "evidence" | "openEvidence"
>) {
  return (
    <div className="research-quotes">
      {locations.map((location) => {
        const source = evidence.find((item) => item.id === location.evidenceId);
        return (
          <div
            className="research-quote"
            key={`${location.evidenceId}-${location.quote}-${location.page ?? ""}`}
          >
            <blockquote>{location.quote}</blockquote>
            <div className="research-quote-source">
              {source ? (
                <button
                  type="button"
                  className="text-link"
                  onClick={() => openEvidence(source)}
                >
                  {source.title}
                </button>
              ) : (
                <span>来源未载入</span>
              )}
              {location.page && <span>第 {location.page} 页</span>}
              {location.table && <span>表格 {location.table}</span>}
              {location.start !== undefined && (
                <span>
                  原文字符 {location.start}–{location.end ?? "…"}
                </span>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
function Calculations({
  rows,
  evidence,
  openEvidence,
}: { rows: Calculation[] } & Pick<Props, "evidence" | "openEvidence">) {
  if (!rows.length) return null;
  return (
    <section className="research-record-section">
      <h3>
        计算记录 <span>{rows.length}</span>
      </h3>
      <div className="research-table-scroll">
        <table className="research-calculations">
          <caption className="sr-only">
            计算结果、输入值、单位与原始来源
          </caption>
          <thead>
            <tr>
              <th>计算</th>
              <th>输入与期间</th>
              <th>结果</th>
              <th>来源</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                <th scope="row">{operationLabels[row.operation]}</th>
                <td>
                  <span className="research-input-values">
                    {row.values.join("，")}
                  </span>
                  {row.periods !== undefined && (
                    <small>{row.periods} 个期间</small>
                  )}
                  {row.rate !== undefined && <small>折现率 {row.rate}</small>}
                </td>
                <td>
                  <strong>{row.result}</strong>
                  <small>{row.unit || "未注明单位"}</small>
                </td>
                <td>
                  <EvidenceRefs
                    ids={row.evidenceIds}
                    evidence={evidence}
                    open={openEvidence}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
function Audits({
  rows,
  evidence,
  openEvidence,
}: { rows: ClaimAudit[] } & Pick<Props, "evidence" | "openEvidence">) {
  const ordered = [...rows].sort(
    (a, b) =>
      b.revision - a.revision ||
      Date.parse(b.createdAt) - Date.parse(a.createdAt),
  );
  const latestId = ordered[0]?.assessmentId;
  const latest = ordered.filter((row) => row.assessmentId === latestId);
  const history = ordered.filter((row) => row.assessmentId !== latestId);
  const render = (items: ClaimAudit[]) =>
    items.map((item) => (
      <article className="research-audit" key={item.id}>
        <header>
          <span
            className={`small-tag ${item.verdict === "supported" ? "tag-accent" : "tag-warning"}`}
          >
            {verdictLabels[item.verdict]}
          </span>
          <span className="research-muted">研究版本 {item.revision}</span>
        </header>
        <h4>{item.statement}</h4>
        <p>{item.reason}</p>
        {item.evidenceLocations.length > 0 && (
          <Quotes
            locations={item.evidenceLocations}
            evidence={evidence}
            openEvidence={openEvidence}
          />
        )}
      </article>
    ));
  return (
    <section className="research-record-section">
      <h3>
        关键论断核查 <span>{latest.length}</span>
      </h3>
      {latest.length ? (
        <>
          {render(latest)}
          {history.length > 0 && (
            <details className="research-record-details">
              <summary>历史论断核查 · {history.length} 条</summary>
              {render(history)}
            </details>
          )}
        </>
      ) : (
        <p className="research-empty">
          尚未记录逐项论断核查。完成独立评审后显示结论和原文位置。
        </p>
      )}
    </section>
  );
}
function Records({
  state,
  evidence,
  openEvidence,
}: { state: ResearchState } & Pick<Props, "evidence" | "openEvidence">) {
  const plan = state.samplingPlans.at(-1);
  const modelUsage = Object.values(state.usage?.modelUsage ?? {});
  const reportedCosts = modelUsage.filter(
    (entry) => entry.costUsd !== undefined,
  );
  const reportedCost = reportedCosts.reduce(
    (sum, entry) => sum + (entry.costUsd ?? 0),
    0,
  );
  const work = state.work;
  return (
    <>
      {state.usage && (
        <dl className="research-usage" aria-label="研究用量">
          <div>
            <dt>工具调用</dt>
            <dd>{state.usage.toolCalls.toLocaleString()} 次</dd>
          </div>
          <div>
            <dt>模型 Token</dt>
            <dd>
              {Object.values(state.usage.tokens)
                .reduce((sum, value) => sum + value, 0)
                .toLocaleString()}
            </dd>
          </div>
          <div>
            <dt>累计执行</dt>
            <dd>
              {state.usage.elapsedMs === undefined
                ? "未记录"
                : `${Math.ceil(state.usage.elapsedMs / 60000)} 分钟`}
            </dd>
          </div>
          <div>
            <dt>已报告模型费用</dt>
            <dd>
              {reportedCosts.length === 0
                ? "未记录"
                : `${reportedCost.toFixed(4)}`}
            </dd>
          </div>
        </dl>
      )}
      {modelUsage.length > 0 && (
        <p className="research-muted">
          模型请求{" "}
          {modelUsage.reduce((sum, item) => sum + (item.modelRequests ?? 0), 0)}{" "}
          次 · 输入{" "}
          {modelUsage
            .reduce((sum, item) => sum + (item.inputTokens ?? 0), 0)
            .toLocaleString()}{" "}
          Token · 输出{" "}
          {modelUsage
            .reduce((sum, item) => sum + (item.outputTokens ?? 0), 0)
            .toLocaleString()}{" "}
          Token。费用仅包括服务商明确返回的记录，搜索等外部服务按各自用量计费。
        </p>
      )}
      {work && (
        <section className="research-record-section">
          <h3>
            研究覆盖 <span>版本 {work.version}</span>
          </h3>
          <p>{work.summary}</p>
          {work.coverage.length > 0 && (
            <ul className="research-coverage">
              {work.coverage.map((item) => (
                <li key={`${item.dimension}-${item.item}`}>
                  <div>
                    <span
                      className={`research-coverage-state is-${item.status}`}
                    >
                      {coverageLabels[item.status]}
                    </span>
                    <span className="research-muted">
                      {dimensionLabels[item.dimension]}
                    </span>
                    <strong>{item.item}</strong>
                  </div>
                  <p>{item.note}</p>
                  {item.evidenceIds.length > 0 && (
                    <EvidenceRefs
                      ids={item.evidenceIds}
                      evidence={evidence}
                      open={openEvidence}
                    />
                  )}
                  {item.searchIds.length > 0 && (
                    <small className="research-muted">
                      {item.searchIds.length} 条检索记录
                    </small>
                  )}
                </li>
              ))}
            </ul>
          )}
          {(
            [
              ["尚待解释", work.unresolved],
              ["证据冲突", work.contradictions],
              ["已否定判断", work.rejectedHypotheses],
              ["下一步调查", work.nextActions],
            ] as const
          ).map(
            ([label, entries]) =>
              entries.length > 0 && (
                <div className="research-open-questions" key={label}>
                  <h4>{label}</h4>
                  <ul>
                    {[...new Set(entries)].map((entry) => (
                      <li key={entry}>{entry}</li>
                    ))}
                  </ul>
                </div>
              ),
          )}
        </section>
      )}
      {plan && (
        <details className="research-record-details">
          <summary>
            采样范围{" "}
            <span>
              版本 {plan.version} · {formatDate(plan.createdAt, true)}
            </span>
          </summary>
          <p>{plan.objective}</p>
          <dl className="research-plan-fields">
            <div>
              <dt>待调查命题</dt>
              <dd>{plan.propositions.join("；")}</dd>
            </div>
            <div>
              <dt>主体类别</dt>
              <dd>{plan.actorTypes.join("、")}</dd>
            </div>
            <div>
              <dt>地区与期间</dt>
              <dd>
                {plan.regions.join("、")} · {plan.period}
              </dd>
            </div>
            <div>
              <dt>来源类别</dt>
              <dd>{plan.sourceTypes.join("、")}</dd>
            </div>
            <div>
              <dt>纳入规则</dt>
              <dd>{plan.inclusionRules.join("；")}</dd>
            </div>
            {plan.exclusionRules.length > 0 && (
              <div>
                <dt>排除规则</dt>
                <dd>{plan.exclusionRules.join("；")}</dd>
              </div>
            )}
            {plan.changeReason && (
              <div>
                <dt>调整原因</dt>
                <dd>{plan.changeReason}</dd>
              </div>
            )}
          </dl>
          {state.samplingPlans.length > 1 && (
            <p className="research-muted">
              已保留 {state.samplingPlans.length} 个采样版本。
            </p>
          )}
        </details>
      )}
      {state.propositions.length > 0 && (
        <details className="research-record-details">
          <summary>
            命题口径 <span>{state.propositions.length} 项</span>
          </summary>
          <ul className="research-record-list">
            {state.propositions.map((item) => (
              <li key={item.id}>
                <h4>{item.label}</h4>
                <p>
                  {item.scope.entity} · {item.scope.metric} ·{" "}
                  {item.scope.geography} · {item.scope.period} ·{" "}
                  {item.scope.direction}
                </p>
              </li>
            ))}
          </ul>
        </details>
      )}
      {state.investigations.length > 0 && (
        <section className="research-record-section">
          <h3>
            调查与写作 <span>{state.investigations.length}</span>
          </h3>
          <ul className="research-record-list">
            {state.investigations.map((item, index) => (
              <li key={item.id}>
                <div className="research-record-row">
                  <strong>
                    {item.question ||
                      (item.role === "writer"
                        ? "报告写作"
                        : `调查 ${index + 1}`)}
                  </strong>
                  <span
                    className={`small-tag ${item.status === "completed" ? "tag-accent" : ""}`}
                  >
                    {statusLabels[item.status] ?? "状态未记录"}
                  </span>
                  <span className="research-muted">
                    {formatDate(item.updatedAt, true)}
                  </span>
                </div>
                {item.scope && <p className="research-muted">{item.scope}</p>}
                {typeof item.findings === "object" ? (
                  <>
                    <p>{item.findings.summary}</p>
                    <details className="research-record-details research-record-inner">
                      <summary>查看调查发现与缺口</summary>
                      {item.findings.findings.map((finding) => (
                        <div
                          className="research-finding"
                          key={`${finding.statement}-${finding.evidenceIds.join(",")}`}
                        >
                          <h4>{finding.statement}</h4>
                          {finding.passage && (
                            <blockquote>{finding.passage}</blockquote>
                          )}
                          <EvidenceRefs
                            ids={finding.evidenceIds}
                            evidence={evidence}
                            open={openEvidence}
                          />
                        </div>
                      ))}
                      {item.findings.gaps.length > 0 && (
                        <div className="research-open-questions">
                          <h4>尚缺资料</h4>
                          <ul>
                            {[...new Set(item.findings.gaps)].map((gap) => (
                              <li key={gap}>{gap}</li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </details>
                  </>
                ) : typeof item.findings === "string" ? (
                  <details className="research-record-details research-record-inner">
                    <summary>
                      {item.role === "writer" ? "查看写作结果" : "查看调查结果"}
                    </summary>
                    <Markdown
                      text={item.findings}
                      evidence={evidence}
                      onEvidence={openEvidence}
                    />
                  </details>
                ) : (
                  <p className="research-muted">
                    {item.error ?? "完成后显示调查发现和依据。"}
                  </p>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      {state.searches.length > 0 && (
        <details className="research-record-details">
          <summary>
            检索记录{" "}
            <span>
              {state.searches.length} 次 · 反证调查{" "}
              {
                state.searches.filter(
                  (item) => item.purpose === "counter_evidence",
                ).length
              }{" "}
              次
            </span>
          </summary>
          <ol className="research-searches">
            {[...state.searches]
              .sort((a, b) => b.sequence - a.sequence)
              .map((item) => (
                <li key={item.id}>
                  <div className="research-record-row">
                    <strong>{item.query}</strong>
                    <span className="small-tag">
                      {purposeLabels[item.purpose]}
                    </span>
                  </div>
                  <p className="research-muted">
                    {item.provider} · {formatDate(item.createdAt, true)} ·{" "}
                    {item.status === "failed"
                      ? "检索失败"
                      : `${item.results.length} 条结果`}
                  </p>
                  {item.error && <p>{item.error}</p>}
                  {item.results.length > 0 && (
                    <details className="research-record-inner">
                      <summary>查看发现的资料</summary>
                      <ul>
                        {item.results.map((result) => (
                          <li key={`${result.url}-${result.title}`}>
                            {safeSourceUrl(result.url) ? (
                              <a
                                className="research-source-link"
                                href={safeSourceUrl(result.url)}
                                target="_blank"
                                rel="noreferrer"
                              >
                                {result.title || result.url}
                                <ExternalLink size={13} />
                              </a>
                            ) : (
                              <span>{result.title}</span>
                            )}
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}
                </li>
              ))}
          </ol>
        </details>
      )}
      {state.sourceLinks.length > 0 && (
        <details className="research-record-details">
          <summary>
            来源关系 <span>{state.sourceLinks.length} 条</span>
          </summary>
          <p className="research-muted">转载保留原始出处，共用同一独立信源。</p>
          <ul className="research-record-list">
            {state.sourceLinks.map((item) => (
              <li key={item.id}>
                <div className="research-source-relation">
                  <EvidenceRefs
                    ids={[item.evidenceId]}
                    evidence={evidence}
                    open={openEvidence}
                  />
                  <span>
                    {item.relationship === "reprint" ? "转载自" : "引用自"}
                  </span>
                  <EvidenceRefs
                    ids={[item.originalEvidenceId]}
                    evidence={evidence}
                    open={openEvidence}
                  />
                </div>
                <p>{item.basis}</p>
                <blockquote>{item.proofQuote}</blockquote>
              </li>
            ))}
          </ul>
        </details>
      )}
      <Calculations
        rows={state.calculations}
        evidence={evidence}
        openEvidence={openEvidence}
      />
    </>
  );
}

export function ResearchNotebook({
  taskId,
  evidence,
  openEvidence,
  active = false,
  mode,
}: Props) {
  const query = useQuery({
    queryKey: ["research-notebook", taskId],
    queryFn: () => api.researchState(taskId),
    refetchInterval: active ? 8000 : false,
  });
  if (query.isPending) return <Loading label="正在读取研究记录…" />;
  if (query.isError)
    return (
      <ErrorNotice
        message={messageOf(query.error)}
        retry={() => void query.refetch()}
      />
    );
  const state = query.data;
  if (mode === "audits")
    return (
      <div className="research-notebook">
        <Audits
          rows={state.audits}
          evidence={evidence}
          openEvidence={openEvidence}
        />
      </div>
    );
  const empty =
    !state.samplingPlans.length &&
    !state.work &&
    !state.investigations.length &&
    !state.searches.length &&
    !state.calculations.length &&
    !state.usage;
  return (
    <section className="research-notebook" aria-label="调查记录与研究覆盖">
      {empty ? (
        <p className="research-empty">
          此任务尚未记录采样计划与调查明细，已有证据仍可查看。
        </p>
      ) : (
        <Records
          state={state}
          evidence={evidence}
          openEvidence={openEvidence}
        />
      )}
    </section>
  );
}
