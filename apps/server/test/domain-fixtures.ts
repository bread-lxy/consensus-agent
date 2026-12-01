// Synthetic software-test fixtures only. Nothing in this file is a real research result or measured model score.
import { randomUUID } from "node:crypto";
import type {
  EntityKind,
  Evidence,
  ResearchBundle,
  ResearchEvent,
  ResearchRepository,
  ResearchTask,
  StrategyVersion,
} from "@consensus/contracts";
import {
  dimensionKeys,
  type EvaluationTaskset,
  ResearchService,
  type StrategyEvaluationRepository,
  type StrategyEvaluationRun,
  sha256,
} from "../src/domain/index.js";
export const NOW = new Date("2026-11-27T12:00:00.000Z");
export class MemoryRepository
  implements ResearchRepository, StrategyEvaluationRepository
{
  settings = new Map<string, unknown>();
  private locks = new Map<string, Promise<void>>();
  tasks = new Map<string, ResearchTask>();
  entities = new Map<EntityKind, Map<string, { id: string; taskId: string }>>();
  figureImages = new Map<string, { taskId: string; png: Uint8Array }>();
  events: ResearchEvent[] = [];
  strategies = new Map<string, StrategyVersion>();
  runs = new Map<string, StrategyEvaluationRun>();
  async listTasks() {
    return structuredClone([...this.tasks.values()]);
  }
  async listStrategies() {
    return structuredClone([...this.strategies.values()]);
  }
  async saveStrategy(strategy: StrategyVersion) {
    this.strategies.set(strategy.id, structuredClone(strategy));
    return structuredClone(strategy);
  }
  async saveStrategyEvaluationRun(run: StrategyEvaluationRun) {
    this.runs.set(run.id, structuredClone(run));
    return structuredClone(run);
  }
  async getSetting<T>(key: string): Promise<T | null> {
    return structuredClone(this.settings.get(key) ?? null) as T | null;
  }
  async setSetting(key: string, value: unknown) {
    this.settings.set(key, structuredClone(value));
  }
  async withLock<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    const result = previous.then(work),
      tail = result.then(
        () => undefined,
        () => undefined,
      );
    this.locks.set(key, tail);
    try {
      return await result;
    } finally {
      if (this.locks.get(key) === tail) this.locks.delete(key);
    }
  }
  async withTaskTransaction<T>(
    taskId: string,
    work: (repo: ResearchRepository) => Promise<T>,
  ): Promise<T> {
    return this.withLock(`task:${taskId}`, async () => {
      const task = structuredClone(this.tasks.get(taskId));
      const entities = structuredClone(this.entities);
      const images = structuredClone(this.figureImages);
      const events = structuredClone(
        this.events.filter((event) => event.taskId === taskId),
      );
      try {
        return await work(this);
      } catch (error) {
        if (task) this.tasks.set(taskId, task);
        else this.tasks.delete(taskId);
        for (const [kind, table] of this.entities) {
          for (const [id, entity] of table)
            if (entity.taskId === taskId) table.delete(id);
          for (const [id, entity] of entities.get(kind) ?? [])
            if (entity.taskId === taskId) table.set(id, entity);
        }
        for (const [id, image] of this.figureImages)
          if (image.taskId === taskId) this.figureImages.delete(id);
        for (const [id, image] of images)
          if (image.taskId === taskId) this.figureImages.set(id, image);
        this.events = [
          ...this.events.filter((event) => event.taskId !== taskId),
          ...events,
        ];
        throw error;
      }
    });
  }
  async createTask(
    input: {
      question: string;
      title?: string;
      asOf?: string;
      language: "zh" | "en";
      model?: ResearchTask["modelSelection"];
    },
    options: Partial<ResearchTask> = {},
    ownerId: string | null = null,
  ) {
    return makeTask(this, {
      ownerId,
      question: input.question,
      title: input.title ?? input.question,
      language: input.language,
      modelSelection: input.model ?? { mode: "auto" },
      asOf: input.asOf ?? new Date().toISOString(),
      status: "queued",
      threadId: null,
      turnId: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      ...options,
    });
  }
  async getTask(id: string) {
    return structuredClone(this.tasks.get(id) ?? null);
  }
  async updateTask(id: string, patch: Partial<ResearchTask>) {
    const task = this.tasks.get(id);
    if (!task) throw new Error("missing task");
    const updated = { ...task, ...patch };
    this.tasks.set(id, updated);
    return structuredClone(updated);
  }
  async listEntities<T>(taskId: string, kind: EntityKind): Promise<T[]> {
    return structuredClone(
      [...(this.entities.get(kind)?.values() ?? [])].filter(
        (e) => e.taskId === taskId,
      ),
    ) as T[];
  }
  async saveEntity<T extends { id: string; taskId: string }>(
    kind: EntityKind,
    entity: T,
  ): Promise<T> {
    const table = this.entities.get(kind) ?? new Map();
    table.set(entity.id, structuredClone(entity));
    this.entities.set(kind, table);
    return structuredClone(entity);
  }
  async saveFigureImage(taskId: string, figureId: string, png: Uint8Array) {
    if (this.entities.get("figures")?.get(figureId)?.taskId !== taskId)
      throw new Error("图表记录不存在或不属于当前任务");
    if (this.figureImages.has(figureId)) throw new Error("图表图片已存在");
    this.figureImages.set(figureId, { taskId, png: new Uint8Array(png) });
  }
  async readFigureImage(
    taskId: string,
    figureId: string,
  ): Promise<Uint8Array | null> {
    const image = this.figureImages.get(figureId);
    return image?.taskId === taskId ? new Uint8Array(image.png) : null;
  }
  async appendEvent(
    taskId: string,
    type: string,
    data: Record<string, unknown>,
  ): Promise<ResearchEvent> {
    const event = {
      id: randomUUID(),
      taskId,
      type,
      timestamp: NOW.toISOString(),
      data: structuredClone(data),
    };
    this.events.push(event);
    return event;
  }
  async getBundle(taskId: string): Promise<ResearchBundle> {
    const task = await this.getTask(taskId);
    if (!task) throw new Error("missing task");
    return {
      task,
      evidence: await this.listEntities(taskId, "evidence"),
      claims: await this.listEntities(taskId, "claims"),
      consensus: await this.listEntities(taskId, "consensus"),
      hypotheses: await this.listEntities(taskId, "hypotheses"),
      assessments: await this.listEntities(taskId, "assessments"),
      criteria: await this.listEntities(taskId, "criteria"),
    };
  }
  async getStrategy(id: string) {
    return structuredClone(this.strategies.get(id) ?? null);
  }
  async getStrategyEvaluationRun(id: string) {
    return structuredClone(this.runs.get(id) ?? null);
  }
  async listStrategyEvaluationRuns(tasksetVersion: string) {
    return structuredClone(
      [...this.runs.values()].filter(
        (r) => r.tasksetVersion === tasksetVersion,
      ),
    );
  }
}
export function makeTask(
  repo: MemoryRepository,
  patch: Partial<ResearchTask> = {},
): ResearchTask {
  const task: ResearchTask = {
    id: randomUUID(),
    title: "软件测试研究",
    question: "公开样本如何看待行业需求变化？",
    status: "running",
    phase: "research",
    language: "zh",
    asOf: "2026-11-27T00:00:00.000Z",
    createdAt: "2026-11-27T11:00:00.000Z",
    updatedAt: NOW.toISOString(),
    model: "fixture-generator",
    threadId: randomUUID(),
    turnId: randomUUID(),
    strategyVersion: "baseline",
    revision: 0,
    reportMarkdown: "",
    error: null,
    ...patch,
  };
  repo.tasks.set(task.id, task);
  return task;
}
export const QUOTE = "需求预计保持增长，但尚无法确定增长幅度。";
export function makeEvidence(
  taskId: string,
  patch: Partial<Evidence> = {},
): Evidence {
  const content = `这是软件测试原文，不是实际公司披露。${QUOTE} 另一种解释是库存变化。`;
  const merged = {
    id: randomUUID(),
    taskId,
    url: "https://example.org/source",
    title: "软件测试材料",
    publisher: "测试发布者",
    publishedAt: "2026-11-20T00:00:00.000Z",
    retrievedAt: "2026-11-27T10:00:00.000Z",
    sourceGroup: "fixture-publisher",
    contentHash: sha256(content),
    content,
    excerpt: QUOTE,
    directed: false,
    kind: "web" as const,
    metadata: {},
    ...patch,
  };
  if (patch.content !== undefined && patch.contentHash === undefined)
    merged.contentHash = sha256(patch.content);
  return merged;
}
export const defaultCriteria = [
  {
    id: "source_reading",
    dimension: "source_integrity" as const,
    description: "主要论断必须引用可以核查的原文。",
    verification: "逐条检查论断和原文是否表达相同的对象、期间与条件。",
    required: true,
  },
];
export function claimInput(evidenceId: string, actor = "测试机构甲") {
  return {
    actor,
    statement: "公开资料表示需求预期仍然保持增长。",
    subject: "行业需求",
    stance: "supports" as const,
    evidenceIds: [evidenceId],
    quote: QUOTE,
  };
}
export function consensusInput(claimIds: string[]) {
  return {
    claimIds,
    samplingRules:
      "先收集所有预先约定的公开来源，再记录观点主体与立场，不以结论筛选资料。",
    summary: "已观察到的公开样本倾向于预期需求增长。",
    limitations: ["软件测试资料仅用于验证程序行为，不表示真实市场观点。"],
  };
}
export async function prepareResearch(
  options: {
    repo?: MemoryRepository;
    task?: ResearchTask;
    criteria?:
      | typeof defaultCriteria
      | EvaluationTaskset["tasks"][number]["criteria"];
  } = {},
) {
  const repo = options.repo ?? new MemoryRepository(),
    task = options.task ?? makeTask(repo),
    service = new ResearchService(repo, { now: () => NOW });
  await service.freezeCriteria(task.id, {
    criteria: options.criteria ?? defaultCriteria,
  });
  const evidence = makeEvidence(task.id);
  await repo.saveEntity("evidence", evidence);
  const claim = await service.addClaim(task.id, claimInput(evidence.id));
  const consensus = await service.freezeConsensus(
    task.id,
    consensusInput([claim.id]),
  );
  await service.saveReport(
    task.id,
    `公开样本仅有一家主体，观点倾向于需求增长，但这不能代表全市场。证据不足以提出额外假设。[evidence:${evidence.id}]`,
  );
  return { repo, task, service, evidence, claim, consensus };
}
export function fixtureReview(bundle: ResearchBundle, score = 4) {
  return {
    dimensions: dimensionKeys.map((key) => ({
      key,
      score,
      reason:
        "这是隔离测试构造的结构化结果，用于验证评分处理逻辑，不是模型评测。",
    })),
    findings: [],
    criteria: bundle.criteria.flatMap((c) =>
      c.criteria.map((item) => ({
        id: item.id,
        result: "met" as "met" | "uncertain" | "not_met",
        reason: "这条标准的测试结果由单元测试显式构造，不代表真实研究质量。",
        evidenceIds: [bundle.evidence[0]!.id],
      })),
    ),
    suggestedActions: [],
  };
}
export function reviewer() {
  return {
    threadId: randomUUID(),
    turnId: randomUUID(),
    model: "fixture-reviewer",
    isolated: true as const,
  };
}
