import { randomUUID } from "node:crypto";
import type { Assessment, ResearchBundle } from "@consensus/contracts";
import { DomainError } from "./errors.js";
import {
  collectResearchEvidenceIds,
  getEvidence,
  inspectReportCitations,
  normalizeActor,
  normalizeSubject,
  resolutionInstant,
  validateClaim,
  validateEvidence,
  validateTaskTime,
} from "./integrity.js";
import { DIMENSIONS, dimensionKeys } from "./schemas.js";

export const RUBRIC_VERSION = "research-integrity-v2";
export const EVALUATOR_VERSION = "research-evaluation-v2";
type Key = (typeof dimensionKeys)[number];
export function programmaticAssessment(
  bundle: ResearchBundle,
  now = new Date(),
): Assessment {
  const findings: Assessment["findings"] = [];
  const scores = Object.fromEntries(
    dimensionKeys.map((key) => [key, 4]),
  ) as Record<Key, number>;
  const reasons = Object.fromEntries(
    dimensionKeys.map((key) => [key, [] as string[]]),
  ) as Record<Key, string[]>;
  const add = (
    key: Key,
    code: string,
    severity: "info" | "warning" | "error",
    message: string,
    cap = 4,
    evidenceIds: string[] = [],
  ) => {
    scores[key] = Math.min(scores[key], cap);
    reasons[key].push(message);
    findings.push({ code, severity, message, evidenceIds });
  };
  const attempt = (key: Key, fn: () => unknown) => {
    try {
      fn();
    } catch (error) {
      const e =
        error instanceof DomainError
          ? error
          : new DomainError("INVALID_RESEARCH_STATE", String(error));
      add(
        key,
        e.code,
        "error",
        e.message,
        0,
        Array.isArray(e.details.evidenceIds)
          ? (e.details.evidenceIds as string[])
          : [],
      );
    }
  };
  attempt("temporal_validity", () => validateTaskTime(bundle.task, now));
  if (!bundle.evidence.length)
    add(
      "source_integrity",
      "NO_EVIDENCE",
      "error",
      "当前任务没有保存可核查原文。",
      0,
    );
  const outcomeIds = new Set(
    bundle.hypotheses.flatMap(
      (hypothesis) => hypothesis.resolution?.evidenceIds ?? [],
    ),
  );
  const reportCitations = inspectReportCitations(
    bundle.task.reportMarkdown,
    bundle.evidence,
  );
  const researchReferences = collectResearchEvidenceIds(bundle);
  for (const evidence of bundle.evidence) {
    const usedInResearch = researchReferences.has(evidence.id);
    const outcomeOnly = outcomeIds.has(evidence.id) && !usedInResearch;
    // All stored documents must remain authentic and chronologically possible.
    // The original asOf applies only after a document is adopted into the research.
    attempt("source_integrity", () =>
      validateEvidence(
        evidence,
        usedInResearch
          ? bundle.task
          : { ...bundle.task, asOf: now.toISOString() },
        now,
      ),
    );
    if (!evidence.publishedAt)
      add(
        "temporal_validity",
        "UNKNOWN_PUBLICATION_DATE",
        usedInResearch ? "warning" : "info",
        usedInResearch
          ? `证据 ${evidence.id} 无可核查发布时间，不能确认它在截止时间前已经公开。`
          : `证据 ${evidence.id} 未登记发布时间，保留原文审计；尚未用于原研究，不据此评价原研究的时间有效性。`,
        usedInResearch ? 2 : 4,
        [evidence.id],
      );
    else if (
      !usedInResearch &&
      !outcomeOnly &&
      Date.parse(evidence.publishedAt) > Date.parse(bundle.task.asOf)
    )
      add(
        "temporal_validity",
        "ARCHIVED_POST_CUTOFF_SOURCE",
        "info",
        `证据 ${evidence.id} 晚于原研究截止时间，保留原文审计；未用于原研究，不纳入历史结论。`,
        4,
        [evidence.id],
      );
  }
  if (!bundle.claims.length)
    add(
      "source_integrity",
      "NO_GROUNDED_CLAIMS",
      "error",
      "没有建立带原文引文的观点记录。",
      0,
    );
  for (const claim of bundle.claims) {
    attempt("source_integrity", () => validateClaim(claim, bundle, now));
    if (
      claim.value !== null &&
      (!claim.metric || !claim.unit || !claim.period)
    ) {
      add(
        "temporal_validity",
        "INCOMPLETE_METRIC_CONTEXT",
        "error",
        `论断 ${claim.id} 的数值缺少指标、单位或期间。`,
        1,
        claim.evidenceIds,
      );
    }
  }
  if (bundle.claims.some((c) => c.value !== null))
    add(
      "temporal_validity",
      "NUMERIC_VALUES_REQUIRE_REVIEW",
      "info",
      "程序检查了数值的单位与期间是否完整；数值推导和指标可比性仍需独立核查。",
    );
  if (bundle.consensus.length !== 1)
    add(
      "consensus_quality",
      "CONSENSUS_NOT_FROZEN",
      "error",
      "当前任务必须有一个不可变的共识样本快照。",
      0,
    );
  for (const snapshot of bundle.consensus) {
    const claimIds = new Set(snapshot.claimIds);
    const evidenceIds = new Set(snapshot.evidenceIds);
    if (!snapshot.samplingRules.trim() || !snapshot.limitations.length)
      add(
        "consensus_quality",
        "UNSPECIFIED_SAMPLE",
        "error",
        "共识快照缺少采样规则或样本局限。",
        1,
      );
    if (snapshot.asOf !== bundle.task.asOf)
      add(
        "temporal_validity",
        "CONSENSUS_CUTOFF_MISMATCH",
        "error",
        "共识快照与任务的截止时间不一致。",
        0,
      );
    attempt("consensus_quality", () => {
      const sources = getEvidence(snapshot.evidenceIds, bundle, now, true);
      if (sources.some((e) => e.directed))
        throw new DomainError(
          "DIRECTED_EVIDENCE_IN_CONSENSUS",
          "定向查找的资料进入了共识样本。",
          { evidenceIds: sources.filter((e) => e.directed).map((e) => e.id) },
        );
    });
    const before = bundle.evidence.filter(
      (e) =>
        e.directed &&
        Date.parse(e.retrievedAt) < Date.parse(snapshot.createdAt),
    );
    if (before.length)
      add(
        "consensus_quality",
        "SAMPLING_ALREADY_DIRECTED",
        "error",
        "共识冻结前已经获取定向证据，无法认定采样与反证搜索相互隔离。",
        0,
        before.map((e) => e.id),
      );
    for (const id of claimIds) {
      const claim = bundle.claims.find((c) => c.id === id);
      if (!claim)
        add(
          "consensus_quality",
          "MISSING_CONSENSUS_CLAIM",
          "error",
          `共识引用的论断 ${id} 不存在。`,
          0,
        );
      else if (claim.evidenceIds.some((e) => !evidenceIds.has(e)))
        add(
          "consensus_quality",
          "INCOMPLETE_CONSENSUS_EVIDENCE",
          "error",
          `共识论断 ${id} 的证据不在冻结样本内。`,
          0,
          claim.evidenceIds,
        );
    }
    const frozenClaims = bundle.claims.filter((claim) =>
      claimIds.has(claim.id),
    );
    const frozenSubjects = new Set(
      frozenClaims.map((claim) => normalizeSubject(claim.subject)),
    );
    const legacy = snapshot.positions.some(
      (position) => position.subject === undefined,
    );
    if (legacy && frozenSubjects.size > 1) {
      const examples = [...frozenSubjects]
        .slice(0, 5)
        .map((subject) => subject.slice(0, 120))
        .join("；");
      add(
        "consensus_quality",
        "LEGACY_MIXED_PROPOSITION_COUNTS",
        "warning",
        `旧快照 ${snapshot.id} 缺少命题分组字段，冻结论断包含 ${frozenSubjects.size} 个命题（前五项：${examples}）。原记录保持不变，不能将其立场总数解释为按命题统计的分布。`,
        2,
        [...new Set(frozenClaims.flatMap((claim) => claim.evidenceIds))],
      );
    } else if (legacy && frozenSubjects.size === 1) {
      add(
        "consensus_quality",
        "LEGACY_SINGLE_PROPOSITION",
        "info",
        `旧快照 ${snapshot.id} 未保存 subject 字段，冻结论断只有一个命题；仅依据该唯一命题检查主体重复，未修改原冻结记录。`,
      );
    }
    const actorsBySubject = new Map<string, string[]>();
    for (const [index, position] of snapshot.positions.entries()) {
      const positionClaims = frozenClaims.filter((claim) =>
        position.claimIds.includes(claim.id),
      );
      const positionSubjects = new Set(
        positionClaims.map((claim) => normalizeSubject(claim.subject)),
      );
      const declared =
        position.subject === undefined
          ? undefined
          : normalizeSubject(position.subject);
      const scope =
        declared ??
        (frozenSubjects.size === 1 && positionSubjects.size === 1
          ? [...positionSubjects][0]
          : undefined);
      if (
        declared !== undefined &&
        (!declared ||
          positionSubjects.size !== 1 ||
          !positionSubjects.has(declared))
      ) {
        add(
          "consensus_quality",
          "POSITION_SUBJECT_MISMATCH",
          "error",
          `快照 ${snapshot.id} 第 ${index + 1} 个立场组的 subject 与所含论断命题不一致；涉及论断：${position.claimIds.join("、")}。`,
          0,
          [...new Set(positionClaims.flatMap((claim) => claim.evidenceIds))],
        );
      }
      if (!position.claimIds.length || !position.actors.length) {
        add(
          "consensus_quality",
          "EMPTY_CONSENSUS_POSITION",
          "error",
          `快照 ${snapshot.id} 第 ${index + 1} 个立场组缺少论断或观点主体，无法构成计数记录。`,
          0,
        );
      }
      // Ambiguous legacy groups remain unclassified; inventing a subject here
      // would hide the original aggregation defect.
      if (scope !== undefined && scope.length) {
        actorsBySubject.set(scope, [
          ...(actorsBySubject.get(scope) ?? []),
          ...position.actors.map(normalizeActor),
        ]);
      }
      if (
        declared !== undefined &&
        positionClaims.length &&
        position.stance !== "uncertain" &&
        positionClaims.some((claim) => claim.stance !== position.stance)
      ) {
        add(
          "consensus_quality",
          "POSITION_STANCE_MISMATCH",
          "error",
          `快照 ${snapshot.id} 命题“${declared}”的立场组与所包含论断立场不一致；涉及论断：${position.claimIds.join("、")}。`,
          0,
          [...new Set(positionClaims.flatMap((claim) => claim.evidenceIds))],
        );
      }
    }
    for (const [subject, actors] of actorsBySubject) {
      const sourceIds = [
        ...new Set(
          frozenClaims
            .filter((claim) => normalizeSubject(claim.subject) === subject)
            .flatMap((claim) => claim.evidenceIds),
        ),
      ];
      if (actors.length !== new Set(actors).size)
        add(
          "consensus_quality",
          "DUPLICATE_CONSENSUS_ACTOR",
          "error",
          `快照 ${snapshot.id} 命题“${subject}”中的同一规范化观点主体被重复计数。`,
          0,
          sourceIds,
        );
      if (new Set(actors).size < 2)
        add(
          "consensus_quality",
          "SINGLE_ACTOR_SAMPLE",
          "warning",
          `命题“${subject}”的公开样本仅有一个观点主体，不能解释为整个市场的共识。`,
          3,
          sourceIds,
        );
      add(
        "consensus_quality",
        "SAMPLE_SCOPE_ONLY",
        "info",
        `命题“${subject}”记录 ${new Set(actors).size} 个规范化观点主体；程序未验证命题语义、文本立场或抽样代表性。`,
        4,
        sourceIds,
      );
    }
    const positioned = snapshot.positions.flatMap(
      (position) => position.claimIds,
    );
    if (
      new Set(positioned).size !== positioned.length ||
      positioned.length !== claimIds.size ||
      positioned.some((id) => !claimIds.has(id))
    ) {
      add(
        "consensus_quality",
        "INVALID_POSITION_MEMBERSHIP",
        "error",
        "立场分组未完整且唯一地包含冻结论断。",
        0,
      );
    }
  }
  if (!bundle.hypotheses.length) {
    add(
      "hypothesis_quality",
      "NO_HYPOTHESIS_DECLARED",
      "info",
      "没有提交非共识假设，普通研究报告可以交付。结构完成度记为 3，不表示已经验证信息增量。",
      3,
    );
    add(
      "falsifiability",
      "NO_FORECAST_DECLARED",
      "info",
      "没有结构化预测，结构完成度记为 3。报告是否包含未登记的预测断言由独立复核检查。",
      3,
    );
  }
  for (const hypothesis of bundle.hypotheses) {
    if (!bundle.consensus.some((s) => s.id === hypothesis.consensusId))
      add(
        "hypothesis_quality",
        "HYPOTHESIS_WITHOUT_CONSENSUS",
        "error",
        `假设 ${hypothesis.id} 没有绑定当前任务的冻结共识。`,
        0,
      );
    attempt("hypothesis_quality", () =>
      getEvidence(
        [
          ...new Set([
            ...hypothesis.evidenceIds,
            ...hypothesis.counterEvidenceIds,
          ]),
        ],
        bundle,
        now,
      ),
    );
    if (
      hypothesis.evidenceIds.some((id) =>
        hypothesis.counterEvidenceIds.includes(id),
      )
    )
      add(
        "hypothesis_quality",
        "SHARED_SUPPORT_COUNTER_DOCUMENT",
        "info",
        "支持与反证包含同一文档，独立复核需要检查各自对应的具体段落，不能将它们计为独立来源。",
      );
    if (!hypothesis.counterEvidenceIds.length)
      add(
        "hypothesis_quality",
        "NO_COUNTEREVIDENCE_FOUND",
        "warning",
        `假设 ${hypothesis.id} 暂无已保存的反证；这不构成假设成立的证据。`,
        3,
      );
    const search = (
      hypothesis as typeof hypothesis & { counterEvidenceSearch?: string }
    ).counterEvidenceSearch;
    if (!search?.trim())
      add(
        "hypothesis_quality",
        "COUNTEREVIDENCE_SEARCH_UNDOCUMENTED",
        "warning",
        `假设 ${hypothesis.id} 缺少反证检索范围记录。`,
        2,
      );
    if (!hypothesis.mechanism.trim() || !hypothesis.divergence.trim())
      add(
        "hypothesis_quality",
        "MISSING_DIVERGENCE_MECHANISM",
        "error",
        "假设缺少与共识的具体差异或作用机制。",
        1,
      );
    if (!hypothesis.falsifier.trim() || !hypothesis.prediction.trim())
      add(
        "falsifiability",
        "UNSPECIFIED_FALSIFIER",
        "error",
        "假设缺少可以判定失败的条件或验证对象。",
        0,
      );
    attempt("falsifiability", () => {
      const resolution = resolutionInstant(hypothesis.resolutionDate);
      if (resolution <= Date.parse(bundle.task.asOf))
        throw new DomainError(
          "NON_PROSPECTIVE_RESOLUTION",
          "验证日期必须晚于研究截止时间。",
        );
      if (resolution <= Date.parse(hypothesis.createdAt))
        add(
          "temporal_validity",
          "RETROSPECTIVE_PREDICTION",
          "warning",
          "假设登记时验证日期已经过去，属于回溯分析，不能当作实时提交的前瞻预测。",
          3,
        );
      else if (resolution <= now.getTime() && hypothesis.status !== "resolved")
        add(
          "falsifiability",
          "FORECAST_AWAITING_RESOLUTION",
          "warning",
          "假设已到验证日期但尚未登记实际结果，不能报告预测成绩。",
          3,
        );
    });
    if (hypothesis.status === "resolved") {
      const resolution = (
        hypothesis as typeof hypothesis & {
          resolution?: {
            verdict: string;
            evidenceIds: string[];
            resolvedAt: string;
            quote: string;
          };
        }
      ).resolution;
      if (!hypothesis.outcome || !resolution)
        add(
          "falsifiability",
          "MISSING_RESOLUTION_EVIDENCE",
          "error",
          "已完成验证的假设缺少实际结果和原文依据。",
          0,
        );
      else
        attempt("falsifiability", () => {
          if (
            Date.parse(resolution.resolvedAt) <
              resolutionInstant(hypothesis.resolutionDate) ||
            Date.parse(resolution.resolvedAt) > now.getTime()
          )
            throw new DomainError(
              "INVALID_RESOLUTION_TIME",
              "结果记录的时间早于验证日期或位于未来。",
            );
          const observationBundle = {
            ...bundle,
            task: { ...bundle.task, asOf: resolution.resolvedAt },
          };
          const sources = getEvidence(
            resolution.evidenceIds,
            observationBundle,
            now,
            true,
          );
          if (
            sources.some(
              (e) =>
                Date.parse(e.publishedAt!) <= Date.parse(bundle.task.asOf) ||
                Date.parse(e.publishedAt!) < Date.parse(hypothesis.createdAt),
            )
          )
            throw new DomainError(
              "OUTCOME_PRECEDES_PREDICTION",
              "验证结果引用了预测登记前的资料。",
            );
          validateClaim(
            { evidenceIds: resolution.evidenceIds, quote: resolution.quote },
            observationBundle,
            now,
          );
          add(
            "falsifiability",
            "OUTCOME_RECORDED_SEPARATELY",
            "info",
            "已记录到期结果和原文；判定是否符合预先条件需要独立核查，不等同于整体预测能力或收益成绩。",
          );
        });
    }
  }
  if (!bundle.task.reportMarkdown.trim())
    add("report_grounding", "REPORT_MISSING", "error", "尚未保存研究报告。", 0);
  const citations = inspectReportCitations(
    bundle.task.reportMarkdown,
    bundle.evidence,
  );
  if (citations.malformed.length || citations.unknown.length)
    add(
      "report_grounding",
      "INVALID_REPORT_CITATIONS",
      "error",
      "报告包含格式错误或不存在的证据引用。",
      0,
      citations.unknown,
    );
  if (!citations.evidenceIds.length)
    add(
      "report_grounding",
      "UNCITED_REPORT",
      "error",
      "报告没有可解析的 [evidence:UUID] 引用。",
      0,
    );
  const expected = new Set([
    ...bundle.consensus.flatMap((s) => s.evidenceIds),
    ...bundle.hypotheses.flatMap((h) => [
      ...h.evidenceIds,
      ...h.counterEvidenceIds,
    ]),
  ]);
  const uncited = [...expected].filter(
    (id) => !citations.evidenceIds.includes(id),
  );
  if (uncited.length)
    add(
      "report_grounding",
      "RELEVANT_EVIDENCE_NOT_CITED",
      "warning",
      "共识或假设的部分支持/反对来源未在报告中引用，需说明取舍。",
      3,
      uncited,
    );
  const criteria = bundle.criteria ?? [];
  if (criteria.length !== 1)
    add(
      "report_grounding",
      "TASK_CRITERIA_NOT_FROZEN",
      "error",
      "任务特定评估标准尚未唯一冻结，不能事后修改标准来提高成绩。",
      0,
    );
  else {
    const frozen = criteria[0]!;
    const firstWork = [
      ...bundle.claims.map((c) => c.createdAt),
      ...bundle.consensus.map((c) => c.createdAt),
      ...bundle.hypotheses.map((h) => h.createdAt),
    ].sort()[0];
    if (firstWork && Date.parse(frozen.frozenAt) > Date.parse(firstWork))
      add(
        "report_grounding",
        "LATE_CRITERIA_FREEZE",
        "error",
        "评估标准在论断或报告形成后才冻结。",
        0,
      );
    add(
      "report_grounding",
      "CRITERIA_REQUIRE_INDEPENDENT_REVIEW",
      "info",
      "程序只确认冻结标准的存在和证据引用，任务特定标准是否满足由独立复核判定。",
    );
    for (const criterion of frozen.criteria)
      attempt("report_grounding", () =>
        getEvidence(criterion.evidenceIds ?? [], bundle, now),
      );
  }
  const fallback: Record<Key, string> = {
    source_integrity: `已检查 ${bundle.evidence.length} 份原文的来源字段、哈希和 ${bundle.claims.length} 条引文的文字匹配；尚未判定论断语义是否成立。`,
    consensus_quality:
      "共识采样和主体去重的结构检查通过；立场归属需要独立阅读判断。",
    hypothesis_quality:
      "假设具有冻结共识、差异、机制、支持/反证的结构记录；信息增量尚未由程序判定。",
    falsifiability:
      "每个假设均有失败条件、验证对象和截止时间；条件能否客观操作由独立复核判断。",
    temporal_validity:
      "已检查资料发布时间、研究截止时间和验证日期的顺序；未消除模型预训练中的历史信息泄漏。",
    report_grounding: `报告包含 ${citations.evidenceIds.length} 个有效证据引用；引用是否支持相邻论断由独立复核判断。`,
  };
  const dimensions = dimensionKeys.map((key) => ({
    key,
    label: DIMENSIONS[key],
    score: scores[key],
    reason: reasons[key].length ? reasons[key].join(" ") : fallback[key],
  }));
  return {
    id: randomUUID(),
    taskId: bundle.task.id,
    revision: bundle.task.revision,
    createdAt: now.toISOString(),
    rubricVersion: RUBRIC_VERSION,
    kind: "programmatic",
    passed:
      !findings.some((f) => f.severity === "error") &&
      dimensions.every((d) => d.score >= 3),
    dimensions,
    findings,
    criteria: criteria.flatMap((c) =>
      c.criteria.map(
        (item) => `${item.id}: ${item.description}；检查：${item.verification}`,
      ),
    ),
    suggestedActions: [
      ...new Set(
        findings.filter((f) => f.severity !== "info").map((f) => f.message),
      ),
    ],
  };
}
