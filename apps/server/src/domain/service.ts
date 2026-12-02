import { randomUUID } from "node:crypto";
import type {
  Assessment,
  Claim,
  ConsensusSnapshot,
  Hypothesis,
  ResearchBundle,
  ResearchRepository,
  ResearchTask,
  TaskCriteria,
} from "@consensus/contracts";
import { z } from "zod";
import { programmaticAssessment, RUBRIC_VERSION } from "./assessment.js";
import { type ResearchFigure, validateFigureReferences } from "./chart.js";
import { DomainError } from "./errors.js";
import {
  assertReportCitations,
  citationText,
  contextHash,
  getEvidence,
  normalizeActor,
  normalizeQuote,
  normalizeSubject,
  resolutionInstant,
  sha256,
  uniqueIds,
  validateClaim,
  validateTaskTime,
} from "./integrity.js";
import {
  assertFrozenCriteria,
  hasPriorResearchResults,
  missingCriteriaDisclosure,
} from "./prerequisites.js";
import {
  type ClaimAuditInput,
  ResearchNotebook,
  registeredSamplingPlans,
  requireProposition,
  researchReviewHash,
  type SearchRecord,
  type SourceLink,
  sourceFamilyIds,
  validateEvidenceLocations,
} from "./research.js";
import {
  buildIndependentReviewRequest,
  type IndependentReviewMode,
  type IndependentReviewRequest,
  parseIndependentReviewOutput,
} from "./review.js";
import {
  claimInputSchema,
  consensusInputSchema,
  DIMENSIONS,
  hypothesisInputSchema,
  hypothesisResolutionInputSchema,
  independentReviewerSchema,
  reportInputSchema,
  taskCriteriaInputSchema,
  taskIdSchema,
} from "./schemas.js";

/** Implement this hook with a DB transaction/advisory lock when several worker processes may write one task. */
export interface TransactionalResearchRepository extends ResearchRepository {
  withTaskTransaction?<T>(
    taskId: string,
    work: (repository: ResearchRepository) => Promise<T>,
  ): Promise<T>;
}
export interface ReviewProvenance {
  mode?: IndependentReviewMode;
  contextHash: string;
  reviewerModel: string;
  reviewerThreadId: string;
  reviewerTurnId: string;
  isolated: boolean;
}
export type IndependentAssessment = Assessment & {
  provenance: ReviewProvenance;
};
export class ResearchService {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly now: () => Date;
  constructor(
    private readonly repo: TransactionalResearchRepository,
    options: { now?: () => Date } = {},
  ) {
    this.now = options.now ?? (() => new Date());
  }
  private async taskBundle(
    repo: ResearchRepository,
    taskId: string,
  ): Promise<ResearchBundle> {
    taskIdSchema.parse(taskId);
    if (!(await repo.getTask(taskId)))
      throw new DomainError("TASK_NOT_FOUND", "研究任务不存在。", {}, 404);
    const bundle = await repo.getBundle(taskId);
    validateTaskTime(bundle.task, this.now());
    return { ...bundle, criteria: bundle.criteria ?? [] };
  }
  private async serial<T>(
    taskId: string,
    work: (repo: ResearchRepository, bundle: ResearchBundle) => Promise<T>,
  ): Promise<T> {
    taskIdSchema.parse(taskId);
    const previous = this.tails.get(taskId) ?? Promise.resolve();
    const operation = previous.then(async () => {
      const run = async (repo: ResearchRepository) =>
        work(repo, await this.taskBundle(repo, taskId));
      return this.repo.withTaskTransaction
        ? this.repo.withTaskTransaction(taskId, run)
        : run(this.repo);
    });
    const tail = operation.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(taskId, tail);
    try {
      return await operation;
    } finally {
      if (this.tails.get(taskId) === tail) this.tails.delete(taskId);
    }
  }
  private assertWritable(task: ResearchTask): void {
    if (["cancelled", "failed"].includes(task.status))
      throw new DomainError(
        "TASK_NOT_WRITABLE",
        "任务已取消或失败，需要恢复运行后才能修改研究内容。",
        {},
        409,
      );
  }
  private async changed(
    repo: ResearchRepository,
    task: ResearchTask,
    type: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    await repo.updateTask(task.id, {
      revision: task.revision + 1,
      updatedAt: this.now().toISOString(),
    });
    await repo.appendEvent(task.id, type, {
      ...data,
      revision: task.revision + 1,
    });
  }
  async freezeCriteria(taskId: string, input: unknown): Promise<TaskCriteria> {
    const value = taskCriteriaInputSchema.parse(input);
    uniqueIds(
      value.criteria.map((item) => item.id),
      "评估标准",
    );
    if (!value.criteria.some((item) => item.required))
      throw new DomainError(
        "NO_REQUIRED_CRITERIA",
        "至少需要一条必需任务标准，不能全部设置为可选。",
      );
    return this.serial(taskId, async (repo, bundle) => {
      this.assertWritable(bundle.task);
      if (bundle.criteria.length)
        throw new DomainError(
          "CRITERIA_ALREADY_FROZEN",
          "任务评估标准已经冻结，不能在看到结果后修改。",
          {},
          409,
        );
      if (
        bundle.claims.length ||
        bundle.consensus.length ||
        bundle.hypotheses.length ||
        bundle.task.reportMarkdown.trim()
      )
        throw new DomainError(
          "LATE_CRITERIA_FREEZE",
          "任务标准必须在建立论断和报告前冻结。",
          {},
          409,
        );
      for (const criterion of value.criteria)
        getEvidence(criterion.evidenceIds ?? [], bundle, this.now());
      const now = this.now().toISOString();
      const criteria: TaskCriteria = {
        id: randomUUID(),
        taskId,
        version: `task-criteria-${sha256(JSON.stringify(value.criteria)).slice(0, 16)}`,
        createdAt: now,
        frozenAt: now,
        criteria: value.criteria,
      };
      await repo.saveEntity("criteria", criteria);
      await this.changed(repo, bundle.task, "criteria.frozen", {
        criteriaId: criteria.id,
        version: criteria.version,
      });
      return criteria;
    });
  }
  async addClaim(taskId: string, input: unknown): Promise<Claim> {
    const value = claimInputSchema.parse(input);
    if (value.value != null && (!value.period || !value.metric || !value.unit))
      throw new DomainError(
        "INCOMPLETE_METRIC_CONTEXT",
        "数值论断必须注明指标、单位和期间。",
      );
    return this.serial(taskId, async (repo, bundle) => {
      this.assertWritable(bundle.task);
      assertFrozenCriteria(bundle);
      const plans = await registeredSamplingPlans(repo, bundle.task);
      if (plans.length && !value.propositionId)
        throw new DomainError(
          "PROPOSITION_REQUIRED",
          "该研究的观点必须绑定已登记的明确命题。",
        );
      if (value.propositionId) {
        const proposition = await requireProposition(
          repo,
          taskId,
          value.propositionId,
        );
        value.subject = proposition.label;
      }
      validateClaim(value, bundle, this.now());
      if (plans.length && !value.evidenceLocations?.length)
        value.evidenceLocations = value.evidenceIds.map((evidenceId) => ({
          evidenceId,
          quote: value.quote,
        }));
      validateEvidenceLocations(
        value.evidenceLocations ?? [],
        bundle,
        this.now(),
        value.evidenceIds,
      );
      const existing = bundle.claims.find(
        (c) =>
          normalizeActor(c.actor) === normalizeActor(value.actor) &&
          normalizeSubject(c.subject) === normalizeSubject(value.subject) &&
          c.statement === value.statement &&
          c.stance === value.stance &&
          normalizeQuote(c.quote) === normalizeQuote(value.quote) &&
          [...c.evidenceIds].sort().join() ===
            [...value.evidenceIds].sort().join(),
      );
      if (existing) return existing;
      const claim: Claim = {
        ...value,
        subject: normalizeSubject(value.subject),
        id: randomUUID(),
        taskId,
        period: value.period ?? null,
        metric: value.metric ?? null,
        value: value.value ?? null,
        unit: value.unit ?? null,
        createdAt: this.now().toISOString(),
      };
      await repo.saveEntity("claims", claim);
      await this.changed(repo, bundle.task, "claim.added", {
        claimId: claim.id,
        evidenceIds: claim.evidenceIds,
      });
      return claim;
    });
  }
  async freezeConsensus(
    taskId: string,
    input: unknown,
  ): Promise<ConsensusSnapshot> {
    const value = consensusInputSchema.parse(input);
    uniqueIds(value.claimIds, "共识论断");
    return this.serial(taskId, async (repo, bundle) => {
      this.assertWritable(bundle.task);
      assertFrozenCriteria(bundle);
      if (bundle.consensus.length)
        throw new DomainError(
          "CONSENSUS_ALREADY_FROZEN",
          "共识样本已经冻结，不能在定向搜索后重写。",
          {},
          409,
        );
      if (bundle.evidence.some((e) => e.directed))
        throw new DomainError(
          "SAMPLING_ALREADY_DIRECTED",
          "冻结共识前已经存在定向证据。请保留该任务的采样问题记录，并使用独立任务重新采样。",
          {},
          409,
        );
      const claims = value.claimIds.map((id) => {
        const claim = bundle.claims.find((c) => c.id === id);
        if (!claim)
          throw new DomainError(
            "CLAIM_NOT_FOUND",
            "共识引用的论断不存在或不属于当前任务。",
            { claimId: id },
          );
        validateClaim(claim, bundle, this.now());
        getEvidence(claim.evidenceIds, bundle, this.now(), true);
        return claim;
      });
      const eligible = bundle.claims.filter((c) =>
        c.evidenceIds.every((id) =>
          bundle.evidence.some(
            (e) => e.id === id && e.publishedAt && !e.directed,
          ),
        ),
      );
      const omitted = eligible.filter((c) => !value.claimIds.includes(c.id));
      if (omitted.length)
        throw new DomainError(
          "INCOMPLETE_CONSENSUS_SAMPLE",
          "冻结时必须包含当前问题已登记的全部合格观点，不能删去反对意见来改变分布。",
          { claimIds: omitted.map((c) => c.id) },
        );
      const aliasMap = new Map<string, { key: string; display: string }>();
      const extraEvidence: string[] = [];
      const limitations = [
        ...value.limitations,
        "该分布仅描述已保存的公开来源样本，不直接代表投资者整体持仓、价格隐含预期或全市场意见。",
      ];
      for (const alias of value.actorAliases) {
        const proof = getEvidence(alias.evidenceIds, bundle, this.now(), true);
        const canonical = normalizeActor(alias.canonicalActor);
        for (const name of [alias.canonicalActor, ...alias.aliases]) {
          const key = normalizeActor(name),
            prior = aliasMap.get(key);
          if (prior && prior.key !== canonical)
            throw new DomainError(
              "CONFLICTING_ACTOR_ALIASES",
              "同一主体别名被分配到不同机构。",
            );
          if (
            !proof.some((e) =>
              normalizeQuote(e.content)
                .toLocaleLowerCase("en-US")
                .includes(normalizeQuote(name).toLocaleLowerCase("en-US")),
            )
          )
            throw new DomainError(
              "UNSUPPORTED_ACTOR_ALIAS",
              "主体别名没有在身份依据原文中出现。",
              { actor: name, evidenceIds: alias.evidenceIds },
            );
          aliasMap.set(key, { key: canonical, display: alias.canonicalActor });
        }
        extraEvidence.push(...alias.evidenceIds);
        limitations.push(
          `主体身份合并记录：${alias.aliases.join("、")} 计入 ${alias.canonicalActor}；身份依据 ${alias.evidenceIds.join("、")}。字符串出现仅证明命名依据，身份关系仍需独立复核。`,
        );
      }
      const subjects = new Map<
        string,
        Map<string, { display: string; claims: Claim[] }>
      >();
      const actorIdentities = new Set<string>();
      for (const claim of claims) {
        const subject = normalizeSubject(claim.subject);
        const actors =
          subjects.get(subject) ??
          new Map<string, { display: string; claims: Claim[] }>();
        const raw = normalizeActor(claim.actor);
        const identity = aliasMap.get(raw) ?? {
          key: raw,
          display: normalizeSubject(claim.actor),
        };
        const actor = actors.get(identity.key) ?? {
          display: identity.display,
          claims: [],
        };
        actor.claims.push(claim);
        actors.set(identity.key, actor);
        actorIdentities.add(identity.key);
        subjects.set(subject, actors);
      }
      const positions: ConsensusSnapshot["positions"] = [];
      for (const [subject, actors] of subjects) {
        for (const stance of ["supports", "opposes", "uncertain"] as const) {
          const matching = [...actors.values()].filter((actor) => {
            const states = new Set(actor.claims.map((claim) => claim.stance));
            return (
              (states.size === 1 ? actor.claims[0]?.stance : "uncertain") ===
              stance
            );
          });
          if (matching.length)
            positions.push({
              subject,
              label: {
                supports: "支持命题",
                opposes: "反对命题",
                uncertain: "不确定或同一主体在本命题下立场冲突",
              }[stance],
              stance,
              actors: matching.map((actor) => actor.display),
              claimIds: matching.flatMap((actor) =>
                actor.claims.map((claim) => claim.id),
              ),
            });
        }
      }
      limitations.push(
        "各命题分别统计观点主体与立场；不同命题的支持、反对和不确定记录不合并为一个比例。",
      );
      if (eligible.length !== bundle.claims.length)
        limitations.push(
          `${bundle.claims.length - eligible.length} 条论断因无法确认截止时间前已公开而未进入分布。`,
        );
      const plans = await registeredSamplingPlans(repo, bundle.task);
      const plan = plans.sort((a, b) => b.version - a.version)[0];
      const links = await repo.listEntities<SourceLink>(taskId, "source_links");
      if (plan) {
        const pending = claims.flatMap((c) => c.evidenceIds),
          seen = new Set<string>();
        while (pending.length) {
          const sourceId = pending.pop();
          if (!sourceId) continue;
          if (seen.has(sourceId)) continue;
          seen.add(sourceId);
          for (const link of links.filter((l) => l.evidenceId === sourceId)) {
            getEvidence([link.originalEvidenceId], bundle, this.now(), true);
            extraEvidence.push(link.originalEvidenceId);
            pending.push(link.originalEvidenceId);
          }
        }
        if (claims.some((c) => !c.propositionId))
          throw new DomainError(
            "CONSENSUS_PROPOSITION_REQUIRED",
            "共识样本中的观点必须绑定明确命题。",
          );
        limitations.push(
          "独立信源按有依据的转载关系归并；原始信源数量和观点主体数量分别计算。",
        );
      }
      const snapshot: ConsensusSnapshot & {
        samplingPlanId?: string;
        sourceFamilyIds?: string[];
      } = {
        id: randomUUID(),
        taskId,
        asOf: bundle.task.asOf,
        createdAt: this.now().toISOString(),
        question: value.question ?? bundle.task.question,
        samplingRules: value.samplingRules,
        claimIds: value.claimIds,
        evidenceIds: [
          ...new Set([
            ...claims.flatMap((c) => c.evidenceIds),
            ...extraEvidence,
          ]),
        ],
        summary: value.summary,
        limitations,
        positions,
        ...(plan
          ? {
              samplingPlanId: plan.id,
              sourceFamilyIds: sourceFamilyIds(
                claims.flatMap((c) => c.evidenceIds),
                links,
              ),
            }
          : {}),
      };
      await repo.saveEntity("consensus", snapshot);
      await this.changed(repo, bundle.task, "consensus.frozen", {
        consensusId: snapshot.id,
        actorCount: actorIdentities.size,
        subjectCount: subjects.size,
        subjectActorCounts: [...subjects].map(([subject, actors]) => ({
          subject,
          actorCount: actors.size,
        })),
        actorAliases: value.actorAliases,
      });
      return snapshot;
    });
  }
  async addHypothesis(taskId: string, input: unknown): Promise<Hypothesis> {
    const value = hypothesisInputSchema.parse(input);
    uniqueIds(value.evidenceIds, "支持证据");
    uniqueIds(value.counterEvidenceIds, "反证");

    return this.serial(taskId, async (repo, bundle) => {
      this.assertWritable(bundle.task);
      assertFrozenCriteria(bundle);
      const frozenConsensus = bundle.consensus.find(
        (c) => c.id === value.consensusId,
      );
      if (!frozenConsensus)
        throw new DomainError(
          "HYPOTHESIS_WITHOUT_CONSENSUS",
          "假设必须绑定当前任务已冻结的共识。",
        );
      const plans = await registeredSamplingPlans(repo, bundle.task);
      if (plans.length) {
        if (!value.propositionId)
          throw new DomainError(
            "HYPOTHESIS_PROPOSITION_REQUIRED",
            "候选假设必须绑定冻结共识中的具体命题。",
          );
        await requireProposition(repo, taskId, value.propositionId);
        const snapshot = frozenConsensus;
        if (
          !bundle.claims.some(
            (c) =>
              c.propositionId === value.propositionId &&
              snapshot.claimIds.includes(c.id),
          )
        )
          throw new DomainError(
            "HYPOTHESIS_PROPOSITION_NOT_FROZEN",
            "假设绑定的命题没有进入所引用的冻结共识。",
          );
        if (!value.competingExplanations?.length)
          throw new DomainError(
            "COMPETING_EXPLANATION_REQUIRED",
            "候选假设需要记录并检查竞争解释。",
          );
        if (!value.counterSearchIds?.length)
          throw new DomainError(
            "COUNTER_SEARCH_REQUIRED",
            "反证调查需要引用实际执行的检索记录。",
          );
        uniqueIds(value.counterSearchIds, "反证检索");
        const searches = await repo.listEntities<SearchRecord>(
          taskId,
          "search_records",
        );
        if (
          value.counterSearchIds.some(
            (id) =>
              !searches.some(
                (s) =>
                  s.id === id &&
                  s.purpose === "counter_evidence" &&
                  s.status === "succeeded" &&
                  s.propositionId === value.propositionId,
              ),
          )
        )
          throw new DomainError(
            "INVALID_COUNTER_SEARCH",
            "反证检索必须是当前命题实际成功执行的搜索，失败或其他命题的记录不能作为依据。",
          );
        if (!value.evidenceLocations?.length)
          throw new DomainError(
            "HYPOTHESIS_LOCATIONS_REQUIRED",
            "候选假设需要登记支持证据与反证的具体引文位置。",
          );
        const located = new Set(
          value.evidenceLocations.map((l) => l.evidenceId),
        );
        if (
          [...value.evidenceIds, ...value.counterEvidenceIds].some(
            (id) => !located.has(id),
          )
        )
          throw new DomainError(
            "HYPOTHESIS_LOCATION_MISSING",
            "每份支持证据与反证都需要可定位的引文。",
          );
      }
      validateEvidenceLocations(
        value.evidenceLocations ?? [],
        bundle,
        this.now(),
        [...value.evidenceIds, ...value.counterEvidenceIds],
      );
      getEvidence(
        [...new Set([...value.evidenceIds, ...value.counterEvidenceIds])],
        bundle,
        this.now(),
      );
      if (
        resolutionInstant(value.resolutionDate) <= Date.parse(bundle.task.asOf)
      )
        throw new DomainError(
          "NON_PROSPECTIVE_RESOLUTION",
          "假设验证日期必须晚于研究截止时间。",
        );
      const now = this.now().toISOString();
      const hypothesis: Hypothesis & { counterEvidenceSearch: string } = {
        ...value,
        id: randomUUID(),
        taskId,
        probability: value.probability ?? null,
        status: "candidate",
        outcome: null,
        createdAt: now,
        updatedAt: now,
      };
      await repo.saveEntity("hypotheses", hypothesis);
      await this.changed(repo, bundle.task, "hypothesis.added", {
        hypothesisId: hypothesis.id,
        consensusId: hypothesis.consensusId,
      });
      return hypothesis;
    });
  }
  /** Record realized outcomes separately; the original cutoff and frozen consensus are preserved. */
  async resolveHypothesis(taskId: string, input: unknown): Promise<Hypothesis> {
    const value = hypothesisResolutionInputSchema.parse(input);
    return this.serial(taskId, async (repo, bundle) => {
      this.assertWritable(bundle.task);
      const hypothesis = bundle.hypotheses.find(
        (h) => h.id === value.hypothesisId,
      );
      if (!hypothesis)
        throw new DomainError(
          "HYPOTHESIS_NOT_FOUND",
          "待验证假设不存在或不属于当前任务。",
        );
      if (hypothesis.status === "resolved")
        throw new DomainError(
          "HYPOTHESIS_ALREADY_RESOLVED",
          "该假设已保存验证结果，不能覆盖历史结果。",
          {},
          409,
        );
      const now = this.now();
      if (resolutionInstant(hypothesis.resolutionDate) > now.getTime())
        throw new DomainError(
          "EARLY_HYPOTHESIS_RESOLUTION",
          "假设尚未到达预先登记的验证日期，不能提前登记最终结果。",
        );
      // Only this path evaluates later sources against the actual observation time.
      const observationBundle = {
        ...bundle,
        task: { ...bundle.task, asOf: now.toISOString() },
      };
      const outcomeEvidence = getEvidence(
        value.evidenceIds,
        observationBundle,
        now,
        true,
      );
      for (const evidence of outcomeEvidence) {
        const published = Date.parse(evidence.publishedAt!);
        if (
          published <= Date.parse(bundle.task.asOf) ||
          published < Date.parse(hypothesis.createdAt)
        )
          throw new DomainError(
            "OUTCOME_PRECEDES_PREDICTION",
            "结果证据必须在原研究截止时间之后、且不早于假设登记时间公开。",
            { evidenceIds: [evidence.id] },
          );
      }
      validateClaim(
        { evidenceIds: value.evidenceIds, quote: value.quote },
        observationBundle,
        now,
      );
      const resolved: Hypothesis & {
        resolution: {
          verdict: typeof value.resolution;
          evidenceIds: string[];
          resolvedAt: string;
          quote: string;
        };
      } = {
        ...hypothesis,
        status: "resolved",
        outcome: value.outcome,
        updatedAt: now.toISOString(),
        resolution: {
          verdict: value.resolution,
          evidenceIds: value.evidenceIds,
          resolvedAt: now.toISOString(),
          quote: value.quote,
        },
      };
      await repo.saveEntity("hypotheses", resolved);
      await this.changed(repo, bundle.task, "hypothesis.resolved", {
        hypothesisId: hypothesis.id,
        resolution: resolved.resolution,
        outcome: resolved.outcome,
      });
      return resolved;
    });
  }
  async saveReport(
    taskId: string,
    markdown: string,
    options: { recoveryMode?: "missing_criteria" } = {},
  ): Promise<ResearchTask> {
    const value = reportInputSchema.parse({ markdown });
    const { recoveryMode } = z
      .object({ recoveryMode: z.literal("missing_criteria").optional() })
      .strict()
      .parse(options);
    return this.serial(taskId, async (repo, bundle) => {
      this.assertWritable(bundle.task);
      const recovering = recoveryMode === "missing_criteria";
      if (
        recovering &&
        (bundle.criteria.length || !hasPriorResearchResults(bundle))
      )
        throw new DomainError(
          "REPORT_RECOVERY_NOT_ALLOWED",
          "只有已存在研究结果且缺少预先冻结标准的历史任务可以恢复诊断报告。",
          {},
          409,
        );
      if (!recovering) assertFrozenCriteria(bundle);
      const disclosure = missingCriteriaDisclosure(bundle.task.language);
      const report =
        recovering && !value.markdown.includes(disclosure)
          ? `${value.markdown}\n\n${disclosure}`
          : value.markdown;
      const notebook = new ResearchNotebook(repo, { now: this.now });
      const research = await notebook.reviewContext(taskId);
      if (
        research &&
        !research.outline?.sections.some((s) => s.keyClaims.length)
      )
        throw new DomainError(
          "REPORT_OUTLINE_REQUIRED",
          "保存报告前需要登记包含关键论断与证据的分析结构。",
        );
      const citations = assertReportCitations(report, bundle.evidence);
      validateFigureReferences(
        bundle,
        await repo.listEntities<ResearchFigure>(taskId, "figures"),
        report,
        this.now(),
      );
      if (research?.outline) {
        const prose = normalizeQuote(citationText(report));
        if (
          research.outline.sections
            .flatMap((section) => section.keyClaims)
            .some((claim) => !prose.includes(normalizeQuote(claim.statement)))
        )
          throw new DomainError(
            "OUTLINE_CLAIM_NOT_IN_REPORT",
            "报告正文需要保留分析结构中的关键论断原句；措辞变化时请先更新报告结构。",
          );
        const usedCalculationIds = new Set(
          research.outline.sections.flatMap(
            (section) => section.calculationIds,
          ),
        );
        for (const calculation of research.calculations ?? []) {
          if (!usedCalculationIds.has(calculation.id)) continue;
          if (
            calculation.evidenceIds.some(
              (id) => !citations.evidenceIds.includes(id),
            )
          )
            throw new DomainError(
              "UNREFERENCED_CALCULATION_EVIDENCE",
              "报告缺少已使用计算的原始来源引用。",
              { calculationId: calculation.id },
            );
        }
      }

      if (
        research?.outline &&
        research.outline.sections
          .flatMap((s) => s.keyClaims)
          .some(
            (c) =>
              !c.evidenceIds.some((id) => citations.evidenceIds.includes(id)),
          )
      )
        throw new DomainError(
          "UNREFERENCED_OUTLINE_EVIDENCE",
          "报告缺少某项关键论断的来源引用，请核查分析结构与正文。",
        );
      getEvidence(citations.evidenceIds, bundle, this.now());
      if (report === bundle.task.reportMarkdown) return bundle.task;
      const task = await repo.updateTask(taskId, {
        reportMarkdown: report,
        revision: bundle.task.revision + 1,
        updatedAt: this.now().toISOString(),
      });
      if (recovering)
        await repo.appendEvent(taskId, "report.recovery", {
          mode: "missing_criteria",
          code: "TASK_CRITERIA_NOT_FROZEN",
          revision: task.revision,
          disclosure,
          existingResults: {
            claims: bundle.claims.length,
            consensus: bundle.consensus.length,
            hypotheses: bundle.hypotheses.length,
            previousReport: Boolean(bundle.task.reportMarkdown.trim()),
          },
        });
      await repo.appendEvent(taskId, "report.saved", {
        revision: task.revision,
        contentHash: sha256(report),
      });
      return task;
    });
  }
  async assess(taskId: string): Promise<Assessment> {
    return this.serial(taskId, async (repo, bundle) => {
      const assessment = programmaticAssessment(bundle, this.now());
      await repo.saveEntity("assessments", assessment);
      await repo.appendEvent(taskId, "assessment.programmatic", {
        assessmentId: assessment.id,
        revision: assessment.revision,
        passed: assessment.passed,
      });
      return assessment;
    });
  }
  async prepareIndependentReview(
    taskId: string,
    options: { mode?: IndependentReviewMode } = {},
  ): Promise<IndependentReviewRequest> {
    const bundle = await this.taskBundle(this.repo, taskId);
    const research = await new ResearchNotebook(this.repo, {
      now: this.now,
    }).reviewContext(taskId);
    return buildIndependentReviewRequest(bundle, {
      research,
      mode: options.mode,
    });
  }
  /** Trusted runtime only. Do not expose this method as a model/MCP write tool. */
  async saveIndependentReview(
    taskId: string,
    request: IndependentReviewRequest,
    raw: unknown,
    reviewerInput: unknown,
  ): Promise<IndependentAssessment> {
    const reviewer = independentReviewerSchema.parse(reviewerInput);
    return this.serial(taskId, async (repo, bundle) => {
      if (
        request.taskId !== taskId ||
        request.revision !== bundle.task.revision ||
        request.contextHash !== contextHash(bundle) ||
        request.rubricVersion !== RUBRIC_VERSION
      )
        throw new DomainError(
          "STALE_INDEPENDENT_REVIEW",
          "复核材料与当前研究状态不一致，需要重新复核。",
          {},
          409,
        );
      if (
        !(
          (request.mode === "standard" && bundle.criteria.length === 1) ||
          (request.mode === "retrospective" && bundle.criteria.length === 0)
        )
      )
        throw new DomainError(
          "INVALID_REVIEW_MODE",
          "评审模式与当前任务的冻结标准不一致，不能将诊断伪装为正式评审。",
        );
      if (reviewer.threadId === bundle.task.threadId)
        throw new DomainError(
          "REVIEW_CONTEXT_NOT_ISOLATED",
          "独立复核必须使用与研究执行不同的上下文。",
        );
      const research = await new ResearchNotebook(repo, {
        now: this.now,
      }).reviewContext(taskId);
      if (
        request.researchContextHash !==
        (research ? researchReviewHash(research) : undefined)
      )
        throw new DomainError(
          "STALE_INDEPENDENT_REVIEW",
          "复核中的采样、检索或报告结构记录已变化，需要重新复核。",
          {},
          409,
        );
      const output = parseIndependentReviewOutput(raw, bundle);
      const audits: ClaimAuditInput[] = output.claimAudits ?? [];
      if (research) {
        const outlineClaims =
          research.outline?.sections.flatMap((s) => s.keyClaims) ?? [];
        if (!outlineClaims.length)
          throw new DomainError(
            "REPORT_OUTLINE_REQUIRED",
            "独立核查需要包含关键论断的报告结构。",
          );
        for (const audit of audits) {
          if (!audit.outlineClaimId) continue;
          const claim = outlineClaims.find(
            (item) => item.id === audit.outlineClaimId,
          );
          if (
            claim &&
            normalizeQuote(audit.statement) !== normalizeQuote(claim.statement)
          )
            throw new DomainError(
              "AUDIT_CLAIM_MISMATCH",
              "核查原句必须与所关联的报告结构关键论断一致，不能用其他句子替代。",
            );
          if (
            claim &&
            audit.verdict === "supported" &&
            !audit.evidenceLocations.some((location) =>
              claim.evidenceIds.includes(location.evidenceId),
            )
          )
            throw new DomainError(
              "AUDIT_CLAIM_EVIDENCE_MISMATCH",
              "支持性核查必须检查该关键论断实际引用的来源。",
            );
        }
        const auditIds = audits.flatMap((a) =>
          a.outlineClaimId ? [a.outlineClaimId] : [],
        );
        uniqueIds(auditIds, "报告关键论断核查");
        if (
          outlineClaims.some((c) => !auditIds.includes(c.id)) ||
          auditIds.some((id) => !outlineClaims.some((c) => c.id === id))
        )
          throw new DomainError(
            "INCOMPLETE_CLAIM_AUDIT",
            "独立核查必须逐项覆盖当前报告结构的全部关键论断。",
          );
      }
      for (const audit of audits) {
        if (
          !normalizeQuote(citationText(bundle.task.reportMarkdown)).includes(
            normalizeQuote(audit.statement),
          )
        )
          throw new DomainError(
            "AUDIT_STATEMENT_NOT_IN_REPORT",
            "核查记录中的论断必须是当前报告里的实际原句。",
          );
        validateEvidenceLocations(audit.evidenceLocations, bundle, this.now());
        if (audit.verdict === "supported" && !audit.evidenceLocations.length)
          throw new DomainError(
            "AUDIT_EVIDENCE_REQUIRED",
            "判定为有证据支持的报告论断需要具体引文。",
          );
      }
      const required = new Set(
        bundle.criteria.flatMap((c) =>
          c.criteria.filter((item) => item.required).map((item) => item.id),
        ),
      );
      const criteriaPassed = output.criteria.every(
        (c) => !required.has(c.id) || c.result === "met",
      );
      const findings = output.findings.filter(
        (finding) =>
          request.mode !== "retrospective" ||
          finding.code !== "TASK_CRITERIA_NOT_FROZEN",
      );
      if (request.mode === "retrospective")
        findings.push({
          code: "TASK_CRITERIA_NOT_FROZEN",
          severity: "error",
          message:
            "本次完成了回顾性独立诊断。任务特定标准未在研究结果形成前冻结，无法补记为事前标准，本次研究不能判定为正式通过。",
          evidenceIds: [],
        });
      for (const audit of audits.filter((a) => a.verdict !== "supported"))
        findings.push({
          code: `REPORT_CLAIM_${audit.verdict.toUpperCase()}`,
          severity: "error",
          message: `${audit.statement}：${audit.reason}`,
          evidenceIds: audit.evidenceLocations.map((l) => l.evidenceId),
        });
      for (const criterion of output.criteria.filter(
        (c) => required.has(c.id) && c.result !== "met",
      ))
        findings.push({
          code: "REQUIRED_CRITERION_UNMET",
          severity: "error",
          message: `标准 ${criterion.id}：${criterion.reason}`,
          evidenceIds: criterion.evidenceIds,
        });
      const assessment: IndependentAssessment = {
        id: randomUUID(),
        taskId,
        revision: bundle.task.revision,
        createdAt: this.now().toISOString(),
        rubricVersion: RUBRIC_VERSION,
        kind: "independent",
        passed:
          request.mode === "standard" &&
          criteriaPassed &&
          !findings.some((f) => f.severity === "error") &&
          output.dimensions.every((d) => d.score >= 3),
        dimensions: output.dimensions.map((d) => ({
          ...d,
          label: DIMENSIONS[d.key],
        })),
        findings,
        criteria: output.criteria.map(
          (c) => `${c.id}: ${c.result}；${c.reason}`,
        ),
        suggestedActions: output.suggestedActions,
        provenance: {
          mode: request.mode,
          contextHash: request.contextHash,
          reviewerModel: reviewer.model,
          reviewerThreadId: reviewer.threadId,
          reviewerTurnId: reviewer.turnId,
          isolated: true,
        },
      };
      await repo.saveEntity("assessments", assessment);
      for (const audit of audits)
        await repo.saveEntity("claim_audits", {
          ...audit,
          id: randomUUID(),
          taskId,
          revision: bundle.task.revision,
          assessmentId: assessment.id,
          reviewer: assessment.provenance,
          createdAt: this.now().toISOString(),
        });
      await repo.appendEvent(taskId, "assessment.independent", {
        assessmentId: assessment.id,
        revision: assessment.revision,
        passed: assessment.passed,
        ...assessment.provenance,
      });
      return assessment;
    });
  }
}
