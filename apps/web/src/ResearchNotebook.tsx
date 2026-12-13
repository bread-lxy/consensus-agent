import type { NotebookLocation as EvidenceLocation, NotebookCalculation as Calculation, NotebookAudit as ClaimAudit, ResearchNotebookState as ResearchState } from "@consensus/web-client";
import type { Evidence } from "./result-model";
import { useQuery } from "@tanstack/react-query";
import { ExternalLink } from "lucide-react";
import { client } from "./api";
import { ErrorNotice, Loading } from "./components";
import { EvidenceRefs, Markdown } from "./result-components";
import { messageOf } from "./model";
import { formatDate } from "./result-model";
import "./research.css";
const noFigures: [] = [];

type Props = {
  sessionId: string;
  evidence: Evidence[];
  openEvidence: (item: Evidence) => void;
  openMaterial: (id: string, line?: number) => void;
  active?: boolean;
  mode: "research" | "audits";
};
const coverageLabels = {
  covered: "已覆盖",
  partial: "部分覆盖",
  missing: "尚未覆盖",
};
const dimensionLabels: Record<string, string> = {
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
const statusLabels: Record<string, string> = {
  saved: "已保存",
  succeeded: "已完成",
  unknown: "状态未知",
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
  openMaterial,
}: { locations: EvidenceLocation[] } & Pick<
  Props,
  "evidence" | "openEvidence" | "openMaterial"
>) {
  return (
    <div className="research-quotes">
      {locations.map((location) => {
        const source = evidence.find((item) => item.id === location.materialId);
        return (
          <div
            className="research-quote"
            key={`${location.materialId}-${location.quote}-${location.page ?? ""}`}
          >
            <blockquote>{location.quote}</blockquote>
            <div className="research-quote-source">
              {source ? (
                <button
                  type="button"
                  className="text-link"
                  onClick={() => openMaterial(location.materialId, location.startLine)}
                >
                  {source.title}
                </button>
              ) : (
                <button type="button" className="text-link" onClick={() => openMaterial(location.materialId, location.startLine)}>材料 {location.materialId}</button>
              )}
              {location.page && <span>第 {location.page} 页</span>}
              {location.table && <span>表格 {location.table}</span>}
              {location.startLine !== undefined && (
                <span>
                  原文行号 {location.startLine}–{location.endLine ?? location.startLine}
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
  openMaterial,
}: { rows: Calculation[] } & Pick<Props, "evidence" | "openEvidence" | "openMaterial">) {
  if (!rows.length) return null;
  return (
    <section className="research-record-section">
      <h3>
        计算记录 <span>{rows.length}</span>
      </h3>
      <div className="research-table-scroll">
        <table className="research-calculations">
          <caption className="sr-only">
            Python 代码、执行结果、单位与输入材料
          </caption>
          <thead>
            <tr>
              <th>计算</th>
              <th>代码与期间</th>
              <th>结果</th>
              <th>输入材料</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                <th scope="row"><button type="button" className="text-link" onClick={() => openMaterial(row.id)}>{row.title}</button><small>{statusLabels[row.execution] ?? row.execution}</small></th>
                <td>
                  <details className="research-record-inner"><summary>Python 代码</summary><pre>{row.code}</pre></details>
                  <small>{row.period || "未注明期间"}</small>
                </td>
                <td>
                  <details className="research-record-inner"><summary>执行日志与输出</summary><pre>{row.logs || "未记录日志"}</pre>{row.error && <p>{row.error}</p>}</details>
                  <small>{row.unit || "未注明单位"}</small>
                  {row.files.map(file => <div key={file.name}>{file.material_id ? <button type="button" className="text-link" onClick={() => openMaterial(file.material_id!)}>{file.name}</button> : <span>{file.name} · {file.reason || file.status}</span>}</div>)}
                  <small>计算环境清理：{({ pending: "等待清理", not_created: "未创建环境", delete_accepted: "已请求删除", failed: "清理失败", unconfirmed: "结果未确认" } as Record<string, string>)[row.cleanup] ?? row.cleanup}</small>
                  {row.cleanupError && <small>{row.cleanupError}</small>}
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
  openMaterial,
}: { rows: ClaimAudit[] } & Pick<Props, "evidence" | "openEvidence" | "openMaterial">) {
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
          <span className="research-muted">记录版本 {item.revision}</span>
        </header>
        <h4>{item.statement}</h4>
        <p>{item.reason}</p>
        {item.evidenceLocations.length > 0 && (
          <Quotes
            locations={item.evidenceLocations}
            evidence={evidence}
            openEvidence={openEvidence}
            openMaterial={openMaterial}
          />
        )}
      </article>
    ));
  return (
    <section className="research-record-section">
      <h3>
        关键论断核查 <span>{latest.length}</span>
      </h3>
      <p className="research-muted">以下为 Agent 保存的自查记录。</p>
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
          尚未提供逐项论断核查记录。保存核查结论与原文行号后可在此查看。
        </p>
      )}
    </section>
  );
}
function Records({
  state,
  evidence,
  openEvidence,
  openMaterial,
}: { state: ResearchState } & Pick<Props, "evidence" | "openEvidence" | "openMaterial">) {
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
      {(state.usage || state.run) && (
        <dl className="research-usage" aria-label="研究用量">
          <div>
            <dt>已保存消息中的工具调用</dt>
            <dd>{state.usage ? `${state.usage.toolCalls.toLocaleString()} 次` : "未记录"}</dd>
          </div>
          <div>
            <dt>已保存消息 Token</dt>
            <dd>
              {state.usage ? Object.values(state.usage.tokens)
                .reduce((sum, value) => sum + value, 0)
                .toLocaleString() : "未记录"}
            </dd>
          </div>
          <div>
            <dt>最近一次运行</dt>
            <dd>{state.run ? `${state.run.used.modelRequests} 次模型请求 · ${state.run.used.toolCalls} 次工具调用` : "未记录"}</dd>
          </div>
          <div>
            <dt>SDK 已知费用估算（美元）</dt>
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
          Token。以上用量仅包含已保存的当前分支消息。费用为 SDK 已知价格的估算，不代表账单；未提供价格的请求不计入估算，搜索等服务另行计量。
        </p>
      )}
      {!work && <p className="research-empty">尚未提供研究覆盖记录。</p>}
      {work && (
        <section className="research-record-section">
          <h3>
            研究覆盖 <span>记录版本 {work.version}</span>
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
                      {dimensionLabels[item.dimension] ?? item.dimension}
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
      {!plan && <p className="research-empty">尚未提供采样范围记录。</p>}
      {plan && (
        <details className="research-record-details">
          <summary>
            采样范围{" "}
            <span>
              记录版本 {plan.version} · {formatDate(plan.createdAt, true)}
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
                    className={`small-tag ${item.status === "saved" ? "tag-accent" : ""}`}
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
                      figures={item.figures ?? noFigures}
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
                      {item.purpose ? purposeLabels[item.purpose] : "未标注用途"}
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
          <p className="research-muted">以下为已保存的来源关系和判断依据。</p>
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
          openMaterial={openMaterial}
      />
    </>
  );
}

export function ResearchNotebook({
  sessionId,
  evidence,
  openEvidence,
  openMaterial,
  active = false,
  mode,
}: Props) {
  const query = useQuery({
    queryKey: ["notebook", sessionId],
    queryFn: ({ signal }) => client.notebook(sessionId, signal),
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
          openMaterial={openMaterial}
        />
      </div>
    );
  const empty =
    !state.samplingPlans.length &&
    !state.work &&
    !state.run &&
    !state.propositions.length &&
    !state.sourceLinks.length &&
    !state.investigations.length &&
    !state.searches.length &&
    !state.calculations.length &&
    !state.usage;
  return (
    <section className="research-notebook" aria-label="调查记录与研究覆盖">
      {empty ? (
        <p className="research-empty">
          此研究尚未保存调查明细、研究覆盖或用量记录，已有材料仍可查看。
        </p>
      ) : (
        <Records
          state={state}
          evidence={evidence}
          openEvidence={openEvidence}
          openMaterial={openMaterial}
        />
      )}
    </section>
  );
}
