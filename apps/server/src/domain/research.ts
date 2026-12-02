import { randomUUID } from "node:crypto";
import type {
  EntityKind,
  ResearchBundle,
  ResearchRepository,
  ResearchTask,
} from "@consensus/contracts";
import { z } from "zod";
import type { NativeSearchRecord } from "../runtime/native-search.js";
import type { ResearchFigure } from "./chart.js";
import { DomainError } from "./errors.js";
import {
  getEvidence,
  normalizeQuote,
  normalizeSubject,
  sha256,
  validateTaskTime,
} from "./integrity.js";

import {
  type claimAuditInputSchema,
  evidenceLocationSchema,
} from "./schemas.js";

export { claimAuditInputSchema, evidenceLocationSchema } from "./schemas.js";

const text = z.string().trim().min(2).max(4000);
const texts = z.array(text).max(50);
const ids = z.array(z.string().uuid()).max(100);
export type EvidenceLocation = z.infer<typeof evidenceLocationSchema>;
export const samplingPlanInputSchema = z
  .object({
    objective: text,
    propositions: texts.min(1),
    actorTypes: texts.min(1),
    regions: texts.min(1),
    period: text,
    sourceTypes: texts.min(1),
    inclusionRules: texts.min(1),
    exclusionRules: texts,
    changeReason: text.optional(),
  })
  .strict();
export const propositionInputSchema = z
  .object({
    id: z.string().uuid().optional(),
    label: text,
    scope: z
      .object({
        entity: text,
        metric: text,
        geography: text,
        period: text,
        direction: text,
      })
      .strict(),
    aliases: texts.default([]),
  })
  .strict();
export const searchRecordInputSchema = z
  .object({
    provider: z.enum(["tavily", "exa", "sec", "codex"]),
    resultSetAvailable: z.boolean().optional(),
    nativeSearchId: z.string().uuid().optional(),
    query: z.string().trim().min(1).max(4000),
    purpose: z.enum(["sampling", "directed", "counter_evidence"]),
    propositionId: z.string().uuid().optional(),
    filters: z.record(z.unknown()).default({}),
    results: z
      .array(
        z
          .object({
            url: z.string().url(),
            title: z.string().max(2000),
            publishedAt: z.string().nullable().optional(),
            snippet: z.string().max(12000).optional(),
            rank: z.number().int().positive().optional(),
            dateBasis: z
              .enum(["provider_estimate", "unknown", "regulatory_filing_date"])
              .optional(),
          })
          .strict(),
      )
      .max(100),
    status: z.enum(["succeeded", "failed"]),
    error: z.string().max(1000).optional(),
    requestId: z.string().max(300).nullable().optional(),
    searchedAt: z.string().datetime().optional(),
    warnings: z.array(z.string().max(2000)).max(100).optional(),
    usage: z.record(z.unknown()).optional(),
  })
  .strict();
export const sourceLinkInputSchema = z
  .object({
    evidenceId: z.string().uuid(),
    originalEvidenceId: z.string().uuid(),
    relationship: z.enum(["reprint", "quotes"]),
    proofQuote: z.string().trim().min(8).max(8000),
    basis: text,
  })
  .strict();
export const researchWorkInputSchema = z
  .object({
    summary: text,
    unresolved: texts,
    contradictions: texts,
    rejectedHypotheses: texts,
    nextActions: texts,
    coverage: z
      .array(
        z
          .object({
            dimension: z.enum([
              "actor",
              "region",
              "period",
              "source_type",
              "proposition",
            ]),
            item: text,
            status: z.enum(["covered", "partial", "missing"]),
            evidenceIds: ids,
            searchIds: ids,
            note: text,
          })
          .strict(),
      )
      .max(100),
    evidenceIds: ids.default([]),
  })
  .strict();
export const reportOutlineInputSchema = z
  .object({
    title: text,
    sections: z
      .array(
        z
          .object({
            heading: text,
            question: text,
            keyClaims: z
              .array(
                z
                  .object({
                    statement: text,
                    evidenceIds: ids.min(1),
                    evidenceLocations: z
                      .array(evidenceLocationSchema)
                      .max(30)
                      .default([]),
                  })
                  .strict(),
              )
              .max(20),
            calculationIds: ids.default([]),
            gaps: texts,
          })
          .strict(),
      )
      .min(1)
      .max(30),
  })
  .strict();
export type ClaimAuditInput = z.infer<typeof claimAuditInputSchema>;

type RecordIdentity = { id: string; taskId: string; createdAt: string };
export type SamplingPlan = z.infer<typeof samplingPlanInputSchema> &
  RecordIdentity & { version: number; beforeFirstSearch: boolean };
export type Proposition = Omit<z.infer<typeof propositionInputSchema>, "id"> &
  RecordIdentity;
export type SearchRecord = z.infer<typeof searchRecordInputSchema> &
  RecordIdentity & {
    samplingPlanId: string;
    sequence: number;
    nativeAudit?: Pick<
      NativeSearchRecord,
      | "nativeItemId"
      | "threadId"
      | "turnId"
      | "queries"
      | "startedAt"
      | "completedAt"
      | "runtimeStartedAt"
      | "runtimeCompletedAt"
      | "startEventId"
      | "completionEventId"
    >;
  };
export type SourceLink = z.infer<typeof sourceLinkInputSchema> & RecordIdentity;
export type ResearchWork = z.infer<typeof researchWorkInputSchema> &
  RecordIdentity & { version: number };
export type ReportOutline = Omit<
  z.infer<typeof reportOutlineInputSchema>,
  "sections"
> &
  RecordIdentity & {
    version: number;
    sections: Array<
      Omit<
        z.infer<typeof reportOutlineInputSchema>["sections"][number],
        "keyClaims"
      > & {
        keyClaims: Array<
          z.infer<
            typeof reportOutlineInputSchema
          >["sections"][number]["keyClaims"][number] & { id: string }
        >;
      }
    >;
  };
export interface ResearchNotebookState {
  version: 2;
  samplingPlans: SamplingPlan[];
  propositions: Proposition[];
  searches: SearchRecord[];
  sourceLinks: SourceLink[];
  work: ResearchWork | null;
  outline: ReportOutline | null;
}
export interface CalculationRecord {
  id: string;
  taskId: string;
  operation: string;
  values: Array<number | string>;
  result: string;
  unit: string;
  periods?: number;
  rate?: number;
  evidenceIds: string[];
}
export type ResearchReviewContext = Pick<
  ResearchNotebookState,
  "samplingPlans" | "propositions" | "searches" | "sourceLinks" | "outline"
> & { calculations?: CalculationRecord[]; figures?: ResearchFigure[] };

export async function registeredSamplingPlans(
  repo: ResearchRepository,
  task: ResearchTask,
) {
  const plans = await repo.listEntities<SamplingPlan>(
    task.id,
    "sampling_plans",
  );
  if (task.researchVersion === 2 && !plans.length)
    throw new DomainError(
      "SAMPLING_PLAN_REQUIRED",
      "该任务必须先登记采样计划，才能添加观点或生成研究结论。",
    );
  return plans;
}

const sourceLocatorSchema = z.object({
  kind: z.enum(["text", "table"]),
  ref: z.string().min(1),
  pages: z.array(z.number().int().positive()),
  start: z.number().int().nonnegative(),
  end: z.number().int().positive(),
});
interface TransactionalRepository extends ResearchRepository {
  withTaskTransaction?<T>(
    taskId: string,
    work: (repo: ResearchRepository) => Promise<T>,
  ): Promise<T>;
}

export function validateEvidenceLocations(
  locations: EvidenceLocation[],
  bundle: ResearchBundle,
  now: Date,
  allowedIds?: string[],
) {
  for (const location of locations) {
    const evidence = getEvidence([location.evidenceId], bundle, now)[0];
    if (!evidence)
      throw new DomainError("EVIDENCE_NOT_FOUND", "引用的证据不存在。");
    if (allowedIds && !allowedIds.includes(location.evidenceId))
      throw new DomainError(
        "UNRELATED_EVIDENCE_LOCATION",
        "引文位置必须属于该论断或假设引用的证据。",
        { evidenceIds: [location.evidenceId] },
      );
    if (
      !normalizeQuote(evidence.content).includes(normalizeQuote(location.quote))
    )
      throw new DomainError(
        "UNSUPPORTED_QUOTE",
        "登记的引文未出现在保存的原文中。",
        { evidenceIds: [location.evidenceId] },
      );
    if (location.page !== undefined || location.table !== undefined) {
      const parsed = z
        .array(sourceLocatorSchema)
        .max(100000)
        .safeParse(evidence.metadata.locators);
      const verified =
        evidence.metadata.extractionMethod === "docling" &&
        parsed.success &&
        parsed.data.some((locator) => {
          // A block spanning several pages does not identify which page contains a particular quote.
          if (
            location.page !== undefined &&
            (locator.pages.length !== 1 || locator.pages[0] !== location.page)
          )
            return false;
          if (
            location.table !== undefined &&
            (locator.kind !== "table" || locator.ref !== location.table)
          )
            return false;
          if (
            locator.end <= locator.start ||
            locator.end > evidence.content.length
          )
            return false;
          if (location.start !== undefined && location.start < locator.start)
            return false;
          if (location.end !== undefined && location.end > locator.end)
            return false;
          return normalizeQuote(
            evidence.content.slice(locator.start, locator.end),
          ).includes(normalizeQuote(location.quote));
        });
      if (!verified)
        throw new DomainError(
          "UNVERIFIED_EVIDENCE_LOCATION",
          "解析记录无法证明该引文位于指定页码或表格；请使用已确认的原文位置。",
          { evidenceIds: [location.evidenceId] },
        );
    }
    if (location.start !== undefined || location.end !== undefined) {
      if (
        location.start === undefined ||
        location.end === undefined ||
        location.end <= location.start ||
        normalizeQuote(evidence.content.slice(location.start, location.end)) !==
          normalizeQuote(location.quote)
      )
        throw new DomainError(
          "INVALID_EVIDENCE_RANGE",
          "字符位置与所引用的原文不一致。",
          { evidenceIds: [location.evidenceId] },
        );
    }
  }
}

export function researchReviewHash(context: ResearchReviewContext): string {
  return sha256(JSON.stringify(context));
}

/** Append-only research decisions. PostgreSQL task transactions serialize authors and investigators. */
export class ResearchNotebook {
  constructor(
    private readonly repo: TransactionalRepository,
    private readonly options: { now?: () => Date } = {},
  ) {}
  private now() {
    return (this.options.now ?? (() => new Date()))();
  }
  private async write<T>(
    taskId: string,
    action: (repo: ResearchRepository, bundle: ResearchBundle) => Promise<T>,
  ): Promise<T> {
    z.string().uuid().parse(taskId);
    const execute = async (repo: ResearchRepository) => {
      if (!(await repo.getTask(taskId)))
        throw new DomainError("TASK_NOT_FOUND", "研究任务不存在。", {}, 404);
      const bundle = await repo.getBundle(taskId);
      validateTaskTime(bundle.task, this.now());
      if (["cancelled", "failed"].includes(bundle.task.status))
        throw new DomainError(
          "TASK_NOT_WRITABLE",
          "任务已停止，需要恢复后才能修改研究记录。",
          {},
          409,
        );
      return action(repo, bundle);
    };
    return this.repo.withTaskTransaction
      ? this.repo.withTaskTransaction(taskId, execute)
      : execute(this.repo);
  }
  private async save<T extends RecordIdentity>(
    repo: ResearchRepository,
    task: ResearchTask,
    kind: EntityKind,
    record: T,
    event: string,
  ) {
    await repo.saveEntity(kind, record);
    await repo.updateTask(task.id, {
      revision: task.revision + 1,
      updatedAt: this.now().toISOString(),
    });
    await repo.appendEvent(task.id, event, {
      recordId: record.id,
      revision: task.revision + 1,
    });
    return record;
  }
  private identity(taskId: string): RecordIdentity {
    return { id: randomUUID(), taskId, createdAt: this.now().toISOString() };
  }
  async state(taskId: string): Promise<ResearchNotebookState> {
    if (!(await this.repo.getTask(taskId)))
      throw new DomainError("TASK_NOT_FOUND", "研究任务不存在。", {}, 404);
    const [samplingPlans, propositions, searches, sourceLinks, work, outlines] =
      await Promise.all([
        this.repo.listEntities<SamplingPlan>(taskId, "sampling_plans"),
        this.repo.listEntities<Proposition>(taskId, "propositions"),
        this.repo.listEntities<SearchRecord>(taskId, "search_records"),
        this.repo.listEntities<SourceLink>(taskId, "source_links"),
        this.repo.listEntities<ResearchWork>(taskId, "research_work"),
        this.repo.listEntities<ReportOutline>(taskId, "report_outlines"),
      ]);
    return {
      version: 2,
      samplingPlans: samplingPlans.sort((a, b) => a.version - b.version),
      propositions: propositions.sort((a, b) => a.id.localeCompare(b.id)),
      searches: searches.sort((a, b) => a.sequence - b.sequence),
      sourceLinks: sourceLinks.sort((a, b) => a.id.localeCompare(b.id)),
      work: work.sort((a, b) => b.version - a.version)[0] ?? null,
      outline: outlines.sort((a, b) => b.version - a.version)[0] ?? null,
    };
  }
  async reviewContext(
    taskId: string,
  ): Promise<ResearchReviewContext | undefined> {
    const { samplingPlans, propositions, searches, sourceLinks, outline } =
      await this.state(taskId);
    const task = await this.repo.getTask(taskId);
    if (!task)
      throw new DomainError("TASK_NOT_FOUND", "研究任务不存在。", {}, 404);
    if (task.researchVersion === 2 && !samplingPlans.length)
      throw new DomainError(
        "SAMPLING_PLAN_REQUIRED",
        "该任务尚未登记采样计划，不能生成或核查研究结论。",
      );
    return samplingPlans.length
      ? {
          samplingPlans,
          propositions,
          searches,
          sourceLinks,
          outline,
          calculations: await this.repo.listEntities<CalculationRecord>(
            taskId,
            "calculations",
          ),
          figures: await this.repo.listEntities<ResearchFigure>(
            taskId,
            "figures",
          ),
        }
      : undefined;
  }

  async saveSamplingPlan(
    taskId: string,
    input: unknown,
  ): Promise<SamplingPlan> {
    const value = samplingPlanInputSchema.parse(input);
    return this.write(taskId, async (repo, bundle) => {
      const prior = await repo.listEntities<SamplingPlan>(
        taskId,
        "sampling_plans",
      );
      const searches = await repo.listEntities<SearchRecord>(
        taskId,
        "search_records",
      );
      const nativeSearches = await repo.listEntities<NativeSearchRecord>(
        taskId,
        "native_searches",
      );
      if (
        !prior.length &&
        (nativeSearches.some((search) => search.status !== "ignored") ||
          searches.length ||
          bundle.evidence.length ||
          bundle.claims.length ||
          bundle.consensus.length)
      )
        throw new DomainError(
          "LATE_SAMPLING_PLAN",
          "首次采样计划必须在检索和登记证据之前保存，不能补写为事前计划。",
        );
      if (bundle.consensus.length)
        throw new DomainError(
          "SAMPLING_ALREADY_FROZEN",
          "共识已冻结，不能改写原采样计划。",
        );
      if (prior.length && !value.changeReason)
        throw new DomainError(
          "SAMPLING_CHANGE_REASON_REQUIRED",
          "修改采样计划需要说明原因，原版本将保留。",
        );
      return this.save(
        repo,
        bundle.task,
        "sampling_plans",
        {
          ...value,
          ...this.identity(taskId),
          version: Math.max(0, ...prior.map((p) => p.version)) + 1,
          beforeFirstSearch:
            !searches.length &&
            !nativeSearches.some((search) => search.status !== "ignored") &&
            !bundle.evidence.length,
        },
        "sampling.plan.saved",
      );
    });
  }
  async assertSearchAllowed(taskId: string): Promise<SamplingPlan> {
    const plans = await this.repo.listEntities<SamplingPlan>(
      taskId,
      "sampling_plans",
    );
    const latest = plans.sort((a, b) => b.version - a.version)[0];
    if (!latest)
      throw new DomainError(
        "SAMPLING_PLAN_REQUIRED",
        "开始搜索前需要保存研究采样计划。",
      );
    return latest;
  }
  async recordSearch(taskId: string, input: unknown): Promise<SearchRecord> {
    const value = searchRecordInputSchema.parse(input);
    return this.write(taskId, async (repo, bundle) => {
      const prior = await repo.listEntities<SearchRecord>(
        taskId,
        "search_records",
      );
      const existing = value.nativeSearchId
        ? prior.find((search) => search.nativeSearchId === value.nativeSearchId)
        : undefined;
      if (existing) {
        if (
          existing.provider !== value.provider ||
          existing.purpose !== value.purpose ||
          existing.propositionId !== value.propositionId
        )
          throw new DomainError(
            "NATIVE_SEARCH_ALREADY_RECORDED",
            "同一原生检索已经登记，不能修改其用途或命题。",
          );
        return existing;
      }
      const notebook = new ResearchNotebook(repo, this.options);
      let plan = await notebook.assertSearchAllowed(taskId);
      let nativeFields: Partial<SearchRecord> = {};
      if (value.provider === "codex") {
        const native = (
          await repo.listEntities<NativeSearchRecord>(taskId, "native_searches")
        ).find((search) => search.id === value.nativeSearchId);
        if (
          !native ||
          native.status !== "completed" ||
          !native.startedAt ||
          !native.completedAt ||
          !native.startEventId ||
          !native.completionEventId ||
          !native.queries.length
        )
          throw new DomainError(
            "NATIVE_SEARCH_NOT_VERIFIED",
            "没有完整的官方原生检索开始与完成记录，不能登记查询。",
          );
        const started = Date.parse(native.startedAt),
          completed = Date.parse(native.completedAt);
        if (
          !Number.isFinite(started) ||
          !Number.isFinite(completed) ||
          completed < started
        )
          throw new DomainError(
            "NATIVE_SEARCH_INVALID_TIME",
            "原生检索事件时间无效。",
          );
        const plans = await repo.listEntities<SamplingPlan>(
          taskId,
          "sampling_plans",
        );
        const atSearch = plans
          .filter((candidate) => Date.parse(candidate.createdAt) <= started)
          .sort((a, b) => b.version - a.version)[0];
        if (!atSearch)
          throw new DomainError(
            "NATIVE_SEARCH_BEFORE_PLAN",
            "原生检索发生在采样计划之前，不能补记为事前采样。",
          );
        plan = atSearch;
        if (value.purpose !== "sampling") {
          const snapshots = bundle.consensus.filter(
            (snapshot) =>
              !value.propositionId ||
              snapshot.claimIds.some((id) =>
                bundle.claims.some(
                  (claim) =>
                    claim.id === id &&
                    claim.propositionId === value.propositionId,
                ),
              ),
          );
          if (
            !snapshots.some(
              (snapshot) => Date.parse(snapshot.createdAt) <= started,
            )
          )
            throw new DomainError(
              "NATIVE_SEARCH_BEFORE_CONSENSUS",
              "该原生检索早于对应共识冻结，不能标为定向或反证检索。",
            );
        }
        if (value.purpose === "counter_evidence" && !value.propositionId)
          throw new DomainError(
            "COUNTER_SEARCH_PROPOSITION_REQUIRED",
            "反证检索必须指定冻结共识中的具体命题。",
          );
        const {
          nativeItemId,
          threadId,
          turnId,
          queries,
          startedAt,
          completedAt,
          runtimeStartedAt,
          runtimeCompletedAt,
          startEventId,
          completionEventId,
        } = native;
        nativeFields = {
          query: native.queries.join("\n").slice(0, 4000),
          results: native.results,
          resultSetAvailable: native.resultSetAvailable,
          searchedAt: native.startedAt,
          status: "succeeded",
          requestId: native.nativeItemId,
          warnings: native.resultSetAvailable
            ? []
            : [
                "官方运行时未返回完整检索结果集合；不能解释为没有结果，来源关联也不能据此视为已验证。",
              ],
          nativeAudit: {
            nativeItemId,
            threadId,
            turnId,
            queries,
            startedAt,
            completedAt,
            runtimeStartedAt,
            runtimeCompletedAt,
            startEventId,
            completionEventId,
          },
        };
      } else if (value.nativeSearchId || value.resultSetAvailable === false) {
        throw new DomainError(
          "INVALID_NATIVE_SEARCH_METADATA",
          "只有可核对的原生检索可以声明结果集合不可用。",
        );
      }
      if (value.propositionId)
        await requireProposition(repo, taskId, value.propositionId);
      if (value.purpose === "sampling" && bundle.consensus.length)
        throw new DomainError(
          "SAMPLING_ALREADY_FROZEN",
          "共识冻结后的搜索应登记为定向调查或反证调查。",
        );
      if (value.purpose !== "sampling" && !bundle.consensus.length)
        throw new DomainError(
          "CONSENSUS_REQUIRED_FOR_DIRECTED_SEARCH",
          "定向调查前需要冻结广泛采样得到的共识。",
        );
      return this.save(
        repo,
        bundle.task,
        "search_records",
        {
          ...value,
          ...nativeFields,
          ...this.identity(taskId),
          samplingPlanId: plan.id,
          sequence: Math.max(0, ...prior.map((p) => p.sequence)) + 1,
        },
        "research.search.recorded",
      );
    });
  }
  async recordNativeSearch(
    taskId: string,
    input: {
      nativeItemId: string;
      purpose: SearchRecord["purpose"];
      propositionId?: string;
    },
  ): Promise<SearchRecord> {
    const matches = (
      await this.repo.listEntities<NativeSearchRecord>(
        taskId,
        "native_searches",
      )
    ).filter(
      (search) =>
        search.nativeItemId === input.nativeItemId &&
        search.status === "completed",
    );
    if (matches.length !== 1)
      throw new DomainError(
        "NATIVE_SEARCH_NOT_VERIFIED",
        "无法唯一定位该任务已完成的官方原生检索，请读取 research_searches。",
      );
    return this.recordSearch(taskId, {
      provider: "codex",
      nativeSearchId: matches[0]!.id,
      query: "Derived from verified native event",
      results: [],
      status: "succeeded",
      purpose: input.purpose,
      ...(input.propositionId ? { propositionId: input.propositionId } : {}),
    });
  }
  async saveProposition(taskId: string, input: unknown): Promise<Proposition> {
    const value = propositionInputSchema.parse(input);
    return this.write(taskId, async (repo, bundle) => {
      await new ResearchNotebook(repo, this.options).assertSearchAllowed(
        taskId,
      );
      const prior = await repo.listEntities<Proposition>(
        taskId,
        "propositions",
      );
      const label = normalizeSubject(value.label);
      const canonicalScope = Object.fromEntries(
        Object.entries(value.scope).map(([k, v]) => [k, normalizeSubject(v)]),
      );
      const sameScope = (p: Proposition) =>
        JSON.stringify(p.scope) === JSON.stringify(canonicalScope);
      const existing = value.id
        ? prior.find((p) => p.id === value.id)
        : prior.find((p) => sameScope(p));
      if (value.id && !existing)
        throw new DomainError(
          "PROPOSITION_NOT_FOUND",
          "命题不存在或不属于当前任务。",
        );
      if (existing) {
        if (!sameScope(existing))
          throw new DomainError(
            "PROPOSITION_SCOPE_CHANGED",
            "已有命题的对象、期间和口径不能改写，请登记新命题。",
          );
        return existing;
      }
      if (
        prior.some((p) =>
          [label, ...value.aliases.map(normalizeSubject)].some((name) =>
            [p.label, ...p.aliases].includes(name),
          ),
        )
      )
        throw new DomainError(
          "AMBIGUOUS_PROPOSITION_LABEL",
          "相同命题名称已有不同范围，请在名称中注明期间、地区或指标差异。",
        );
      const proposition: Proposition = {
        ...this.identity(taskId),
        label,
        scope: canonicalScope as Proposition["scope"],
        aliases: [...new Set(value.aliases.map(normalizeSubject))],
      };
      return this.save(
        repo,
        bundle.task,
        "propositions",
        proposition,
        "research.proposition.saved",
      );
    });
  }
  async linkSource(taskId: string, input: unknown): Promise<SourceLink> {
    const value = sourceLinkInputSchema.parse(input);
    return this.write(taskId, async (repo, bundle) => {
      if (value.evidenceId === value.originalEvidenceId)
        throw new DomainError(
          "SOURCE_LINK_CYCLE",
          "来源不能引用自身作为原始出处。",
        );
      const evidence = getEvidence(
        [value.evidenceId, value.originalEvidenceId],
        bundle,
        this.now(),
      );
      if (
        !normalizeQuote(evidence[0]?.content ?? "").includes(
          normalizeQuote(value.proofQuote),
        )
      )
        throw new DomainError(
          "UNSUPPORTED_SOURCE_LINK",
          "来源关系的依据引文未出现在该来源原文中。",
        );
      const links = await repo.listEntities<SourceLink>(taskId, "source_links");
      const existing = links.find(
        (l) =>
          l.evidenceId === value.evidenceId &&
          l.originalEvidenceId === value.originalEvidenceId &&
          l.relationship === value.relationship,
      );
      if (existing) return existing;
      if (
        value.relationship === "reprint" &&
        links.some(
          (l) =>
            l.evidenceId === value.evidenceId && l.relationship === "reprint",
        )
      )
        throw new DomainError(
          "CONFLICTING_SOURCE_ORIGIN",
          "转载来源已经登记了原始出处，不能覆盖历史来源关系。",
        );
      const pending = [value.originalEvidenceId],
        visited = new Set<string>();
      while (pending.length) {
        const current = pending.pop();
        if (!current) continue;
        if (current === value.evidenceId)
          throw new DomainError(
            "SOURCE_LINK_CYCLE",
            "来源关系将产生循环引用。",
          );
        if (visited.has(current)) continue;
        visited.add(current);
        pending.push(
          ...links
            .filter((l) => l.evidenceId === current)
            .map((l) => l.originalEvidenceId),
        );
      }
      if (
        bundle.consensus.some((c) => c.evidenceIds.includes(value.evidenceId))
      )
        throw new DomainError(
          "SOURCE_IDENTITY_FROZEN",
          "共识已经冻结，不能改写其样本的来源关系。",
        );
      return this.save(
        repo,
        bundle.task,
        "source_links",
        { ...value, ...this.identity(taskId) },
        "research.source.linked",
      );
    });
  }
  async updateWork(taskId: string, input: unknown): Promise<ResearchWork> {
    const value = researchWorkInputSchema.parse(input);
    return this.write(taskId, async (repo, bundle) => {
      getEvidence(
        [
          ...new Set([
            ...value.evidenceIds,
            ...value.coverage.flatMap((c) => c.evidenceIds),
          ]),
        ],
        bundle,
        this.now(),
      );
      const searches = await repo.listEntities<SearchRecord>(
        taskId,
        "search_records",
      );
      if (
        value.coverage
          .flatMap((c) => c.searchIds)
          .some((id) => !searches.some((s) => s.id === id))
      )
        throw new DomainError(
          "SEARCH_RECORD_NOT_FOUND",
          "覆盖记录引用了不存在的检索记录。",
        );
      for (const coverage of value.coverage)
        if (coverage.status === "covered" && !coverage.evidenceIds.length)
          throw new DomainError(
            "COVERAGE_WITHOUT_EVIDENCE",
            "已覆盖的研究范围必须引用实际保存的证据。",
          );
      const prior = await repo.listEntities<ResearchWork>(
        taskId,
        "research_work",
      );
      return this.save(
        repo,
        bundle.task,
        "research_work",
        {
          ...value,
          ...this.identity(taskId),
          version: Math.max(0, ...prior.map((p) => p.version)) + 1,
        },
        "research.work.updated",
      );
    });
  }
  async saveOutline(taskId: string, input: unknown): Promise<ReportOutline> {
    const value = reportOutlineInputSchema.parse(input);
    return this.write(taskId, async (repo, bundle) => {
      await new ResearchNotebook(repo, this.options).assertSearchAllowed(
        taskId,
      );
      if (!value.sections.some((section) => section.keyClaims.length))
        throw new DomainError(
          "EMPTY_REPORT_OUTLINE",
          "报告结构至少需要一项有证据依据的关键论断。",
        );
      for (const section of value.sections)
        for (const claim of section.keyClaims) {
          getEvidence(claim.evidenceIds, bundle, this.now());
          validateEvidenceLocations(
            claim.evidenceLocations,
            bundle,
            this.now(),
            claim.evidenceIds,
          );
        }
      const calculations = await repo.listEntities<CalculationRecord>(
        taskId,
        "calculations",
      );
      for (const section of value.sections) {
        const sectionEvidence = new Set(
          section.keyClaims.flatMap((claim) => claim.evidenceIds),
        );
        for (const id of section.calculationIds) {
          const calculation = calculations.find(
            (item) => item.id === id && item.taskId === taskId,
          );
          if (!calculation)
            throw new DomainError(
              "CALCULATION_NOT_FOUND",
              "报告结构引用了未保存的计算结果。",
            );
          getEvidence(calculation.evidenceIds, bundle, this.now());
          if (
            !calculation.evidenceIds.length ||
            calculation.evidenceIds.some(
              (evidenceId) => !sectionEvidence.has(evidenceId),
            )
          )
            throw new DomainError(
              "UNLINKED_CALCULATION_EVIDENCE",
              "计算的全部来源必须关联到同一报告章节的关键论断。",
              { calculationId: id },
            );
        }
      }
      const prior = await repo.listEntities<ReportOutline>(
        taskId,
        "report_outlines",
      );
      const outline: ReportOutline = {
        ...value,
        ...this.identity(taskId),
        version: Math.max(0, ...prior.map((p) => p.version)) + 1,
        sections: value.sections.map((section) => ({
          ...section,
          keyClaims: section.keyClaims.map((claim) => ({
            ...claim,
            id: randomUUID(),
          })),
        })),
      };
      return this.save(
        repo,
        bundle.task,
        "report_outlines",
        outline,
        "research.outline.saved",
      );
    });
  }
}

export async function requireProposition(
  repo: ResearchRepository,
  taskId: string,
  id: string,
): Promise<Proposition> {
  const proposition = (
    await repo.listEntities<Proposition>(taskId, "propositions")
  ).find((p) => p.id === id);
  if (!proposition)
    throw new DomainError(
      "PROPOSITION_NOT_FOUND",
      "命题不存在或不属于当前任务。",
    );
  return proposition;
}

/** Count original documents separately from viewpoint actors; quotations do not imply common authorship. */
export function sourceFamilyIds(
  evidenceIds: string[],
  links: SourceLink[],
): string[] {
  return [
    ...new Set(
      evidenceIds.map((id) => {
        const visited = new Set<string>();
        let current = id;
        while (!visited.has(current)) {
          visited.add(current);
          const link = links.find(
            (l) => l.evidenceId === current && l.relationship === "reprint",
          );
          if (!link) break;
          current = link.originalEvidenceId;
        }
        return current;
      }),
    ),
  ];
}
