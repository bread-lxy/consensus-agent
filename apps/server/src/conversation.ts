import { randomUUID } from "node:crypto";
import {
  AskUserInput,
  type ConversationMessage,
  ConversationMessageInput,
  type ConversationState,
  DeliveryInput,
  PlanContent,
  type ResearchBundle,
  type ResearchDelivery,
  type ResearchEvent,
  type ResearchPlan,
  type ResearchRepository,
  type ResearchTask,
  type UserQuestions,
  type WorkRun,
  WorkRunFailure,
  WorkRunKind,
} from "@consensus/contracts";
import { z } from "zod";
import { DomainError } from "./domain/errors.js";
import { assertReportCitations } from "./domain/integrity.js";
import { isLegacyPlan, isLegacyQuestions } from "./legacy-interactions.js";

interface ConversationRepository extends ResearchRepository {
  withTaskTransaction?<T>(
    taskId: string,
    work: (repository: ResearchRepository) => Promise<T>,
  ): Promise<T>;
  listMessages?(taskId: string): Promise<ResearchEvent[]>;
  getSetting?<T>(key: string): Promise<T | null>;
  setSetting?(key: string, value: unknown): Promise<void>;
}

const idSchema = z.string().uuid();
const pendingMessage = (message: ConversationMessage) =>
  message.role === "user" && ["received", "queued"].includes(message.status);
const byTime = <T extends { createdAt: string }>(items: T[]): T[] =>
  items.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
const conflict = (code: string, message: string) =>
  new DomainError(code, message, {}, 409);
const missing = (name: string) =>
  new DomainError(
    "CONVERSATION_NOT_FOUND",
    `${name}不存在或不属于当前研究。`,
    {},
    404,
  );
const contentOf = (plan: ResearchPlan): PlanContent => PlanContent.parse(plan);
const same = (left: unknown, right: unknown) =>
  JSON.stringify(left) === JSON.stringify(right);

/** Durable interaction state shares the research transaction and its task-level lock. */
export class ConversationService {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly now: () => Date;

  constructor(
    private readonly repo: ConversationRepository,
    options: { now?: () => Date } = {},
  ) {
    this.now = options.now ?? (() => new Date());
  }

  /** Upgrade only recognized, unapproved templates; keep all answers and versions. */
  async refreshLegacyPreparation(taskId: string): Promise<boolean> {
    return this.serial(taskId, async (repo, task) => {
      if (
        !repo.getSetting ||
        !repo.setSetting ||
        !["waiting_user", "queued", "interrupted", "waiting_provider"].includes(
          task.status,
        ) ||
        task.reportMarkdown.trim()
      )
        return false;
      const key = `interaction-upgrade:${taskId}`;
      if (await repo.getSetting(key)) return false;
      const state = await this.read(repo, task);
      if (
        state.mode !== "interactive" ||
        state.plans.some((plan) => plan.status === "approved") ||
        state.runs.some((run) => run.status === "running")
      )
        return false;
      const pending = state.questions.find(
        (question) => question.id === state.pendingQuestionId,
      );
      const latestPlan = state.plans.find(
        (plan) => plan.id === state.latestPlanId,
      );
      // A later user edit still belongs to the original template's plan history.
      // Its content remains available to the new author in userPlanEdits.
      const legacyPlan =
        latestPlan?.status === "draft" &&
        state.plans.some((plan) => isLegacyPlan(plan, task.question));
      if (pending && !isLegacyQuestions(pending, task.question)) return false;
      if (!pending && !legacyPlan) return false;
      const [criteria, consensus] = await Promise.all([
        repo.listEntities(taskId, "criteria"),
        repo.listEntities(taskId, "consensus"),
      ]);
      if (criteria.length || consensus.length) return false;
      if (pending)
        await repo.saveEntity("user_questions", {
          ...pending,
          status: "superseded",
        });
      if (latestPlan?.status === "draft")
        await repo.saveEntity("research_plans", {
          ...latestPlan,
          status: "superseded",
        });
      const upgrade = {
        version: 1,
        questionId: pending?.id ?? null,
        planId: latestPlan?.id ?? null,
        previousThreadId: task.threadId,
        upgradedAt: this.now().toISOString(),
      };
      await repo.setSetting(key, upgrade);
      await repo.setSetting(`conversation-execution:${taskId}`, {
        phase: "research",
        correction: 0,
      });
      // Retain the old checkpoint under its original ID; do not replay retired tools.
      await repo.updateTask(taskId, {
        status: "queued",
        phase: "正在分析研究需求",
        error: null,
        threadId: null,
        turnId: null,
      });
      await repo.appendEvent(
        taskId,
        "conversation.preparation_refreshed",
        upgrade,
      );
      return true;
    });
  }

  private async serial<T>(
    taskId: string,
    work: (repo: ConversationRepository, task: ResearchTask) => Promise<T>,
  ): Promise<T> {
    idSchema.parse(taskId);
    const previous = this.tails.get(taskId) ?? Promise.resolve();
    const operation = previous.then(async () => {
      const execute = async (repo: ResearchRepository) => {
        const task = await repo.getTask(taskId);
        if (!task) throw missing("研究任务");
        return work(repo as ConversationRepository, task);
      };
      return this.repo.withTaskTransaction
        ? this.repo.withTaskTransaction(taskId, execute)
        : execute(this.repo);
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

  private async read(
    repo: ConversationRepository,
    task: ResearchTask,
  ): Promise<ConversationState> {
    const [messages, runs, questions, plans, deliveries, legacyEvents] =
      await Promise.all([
        repo.listEntities<ConversationMessage>(
          task.id,
          "conversation_messages",
        ),
        repo.listEntities<WorkRun>(task.id, "work_runs"),
        repo.listEntities<UserQuestions>(task.id, "user_questions"),
        repo.listEntities<ResearchPlan>(task.id, "research_plans"),
        repo.listEntities<ResearchDelivery>(task.id, "research_deliveries"),
        repo.listMessages?.(task.id) ?? Promise.resolve([]),
      ]);
    const known = new Set(messages.map((message) => message.id));
    const legacy: ConversationMessage[] = legacyEvents
      .filter((event) =>
        ["message.user", "message.assistant"].includes(event.type),
      )
      .filter(
        (event) =>
          !known.has(String(event.data.messageId ?? event.data.id ?? "")),
      )
      .map((event) => ({
        id: `legacy:${event.id}`,
        taskId: task.id,
        role: event.type === "message.user" ? "user" : "assistant",
        content: String(event.data.text ?? event.data.content ?? ""),
        ...(typeof event.data.itemId === "string"
          ? { itemId: event.data.itemId }
          : {}),
        phase: "legacy",
        priority: "immediate",
        status: "handled",
        runId: null,
        artifactIds: [],
        createdAt: event.timestamp,
        updatedAt: event.timestamp,
      }));
    byTime(questions);
    byTime(deliveries);
    plans.sort((left, right) => left.version - right.version);
    runs.sort((left, right) => left.startedAt.localeCompare(right.startedAt));
    const pending = questions
      .filter((question) => question.status === "pending")
      .at(-1);
    const latestPlan = plans.at(-1);
    const approved = plans.some((plan) => plan.status === "approved");
    const answered = questions.some(
      (question) => question.status === "answered",
    );
    const stage: ConversationState["stage"] = pending
      ? "awaiting_answers"
      : latestPlan?.status === "draft"
        ? "awaiting_plan"
        : approved
          ? "research"
          : answered
            ? "planning"
            : "clarification";
    return {
      mode:
        task.interactionMode === "interactive" ||
        messages.some((message) => message.phase !== "legacy") ||
        plans.length ||
        questions.length
          ? "interactive"
          : "legacy",
      stage,
      messages: byTime([...legacy, ...messages]),
      runs,
      questions,
      plans,
      deliveries,
      activeRunId:
        runs.filter((run) => run.status === "running").at(-1)?.id ?? null,
      pendingQuestionId: pending?.id ?? null,
      latestPlanId: latestPlan?.id ?? null,
    };
  }

  // The durable task status lets startup recover a write that preceded queue notification.
  private async schedule(
    repo: ResearchRepository,
    taskId: string,
  ): Promise<void> {
    const task = await repo.getTask(taskId);
    const runs = await repo.listEntities<WorkRun>(taskId, "work_runs");
    if (
      task &&
      task.status !== "running" &&
      !runs.some((run) => run.status === "running")
    )
      await repo.updateTask(taskId, {
        status: "queued",
        phase: "等待继续处理",
      });
  }

  state(taskId: string): Promise<ConversationState> {
    return this.serial(taskId, (repo, task) => this.read(repo, task));
  }

  async acceptMessage(
    taskId: string,
    input: ConversationMessageInput,
  ): Promise<{ message: ConversationMessage; changed: boolean }> {
    const value = ConversationMessageInput.parse(input);
    return this.serial(taskId, async (repo, task) => {
      const existing = (
        await repo.listEntities<ConversationMessage>(
          taskId,
          "conversation_messages",
        )
      ).find((item) => item.id === value.id);
      if (existing) {
        if (
          existing.role !== "user" ||
          existing.content !== value.content ||
          !same(existing.selection, value.selection) ||
          !same(existing.model, value.model)
        )
          throw conflict(
            "MESSAGE_ID_REUSED",
            "这条消息的编号已用于其他内容，请使用新的消息编号。",
          );
        return { message: existing, changed: false };
      }
      if (value.selection) {
        const delivery = (
          await repo.listEntities<ResearchDelivery>(
            taskId,
            "research_deliveries",
          )
        ).find((item) => item.id === value.selection?.artifactId);
        if (!delivery || delivery.version !== value.selection.version)
          throw missing("选中的成果版本");
      }
      const timestamp = this.now().toISOString();
      const message: ConversationMessage = {
        ...value,
        taskId,
        role: "user",
        phase: "delivery",
        status: value.priority === "queued" ? "queued" : "received",
        runId: null,
        createdAt: timestamp,
        updatedAt: timestamp,
        artifactIds: [],
      };
      await repo.saveEntity("conversation_messages", message);
      if (value.model) {
        await repo.updateTask(taskId, {
          modelSelection: value.model,
          // A new selection is a request; the existing thread still belongs to
          // its previous provider until the engine starts the replacement.
          ...(!task.threadId
            ? {
                model:
                  value.model.mode === "explicit" ? value.model.modelId : null,
                modelProvider:
                  value.model.mode === "explicit"
                    ? value.model.providerId
                    : null,
              }
            : {}),
        });
      }
      await this.schedule(repo, taskId);
      await repo.appendEvent(taskId, "message.user", {
        text: message.content,
        messageId: message.id,
        ...(message.itemId ? { itemId: message.itemId } : {}),
        phase: message.phase,
        priority: message.priority,
        status: message.status,
        runId: null,
        ...(message.model ? { model: message.model } : {}),
      });
      return { message, changed: true };
    });
  }

  async updateMessage(
    taskId: string,
    id: string,
    input: { priority?: "immediate" | "queued"; status?: "withdrawn" },
  ): Promise<ConversationMessage> {
    idSchema.parse(id);
    const patch = z
      .object({
        priority: z.enum(["immediate", "queued"]).optional(),
        status: z.literal("withdrawn").optional(),
      })
      .refine(
        (value) => value.priority !== undefined || value.status !== undefined,
      )
      .parse(input);
    return this.serial(taskId, async (repo) => {
      const message = (
        await repo.listEntities<ConversationMessage>(
          taskId,
          "conversation_messages",
        )
      ).find((item) => item.id === id);
      if (!message) throw missing("消息");
      if (message.status === "withdrawn" && patch.status === "withdrawn")
        return message;
      if (!pendingMessage(message))
        throw conflict(
          "MESSAGE_ALREADY_PROCESSING",
          "这条消息已开始处理，不能撤回或改变优先级。",
        );
      const priority = patch.priority ?? message.priority;
      const updated: ConversationMessage = {
        ...message,
        priority,
        status: patch.status ?? (priority === "queued" ? "queued" : "received"),
        updatedAt: this.now().toISOString(),
      };
      await repo.saveEntity("conversation_messages", updated);
      await repo.appendEvent(taskId, "message.updated", {
        messageId: id,
        priority,
        status: updated.status,
      });
      return updated;
    });
  }

  async startRun(
    taskId: string,
    kind: WorkRunKind,
    messageIds: string[] = [],
  ): Promise<WorkRun> {
    WorkRunKind.parse(kind);
    z.array(idSchema).parse(messageIds);
    if (new Set(messageIds).size !== messageIds.length)
      throw conflict("DUPLICATE_MESSAGES", "同一消息不能重复加入一轮工作。");
    return this.serial(taskId, async (repo) => {
      const runs = await repo.listEntities<WorkRun>(taskId, "work_runs");
      if (runs.some((run) => run.status === "running"))
        throw conflict("RUN_ALREADY_ACTIVE", "当前研究已有一轮工作正在执行。");
      const messages = await repo.listEntities<ConversationMessage>(
        taskId,
        "conversation_messages",
      );
      const claimed = messageIds.map((id) => {
        const message = messages.find((item) => item.id === id);
        if (!message) throw missing("待处理消息");
        if (!pendingMessage(message))
          throw conflict(
            "MESSAGE_NOT_PENDING",
            "消息已处理或正在其他轮次中处理。",
          );
        return message;
      });
      const timestamp = this.now().toISOString();
      const run: WorkRun = {
        id: randomUUID(),
        taskId,
        kind,
        status: "running",
        messageIds,
        startedAt: timestamp,
        endedAt: null,
        updatedAt: timestamp,
        activity: "正在准备回答",
        summary: "",
      };
      await repo.saveEntity("work_runs", run);
      for (const message of claimed)
        await repo.saveEntity("conversation_messages", {
          ...message,
          status: "processing" as const,
          runId: run.id,
          updatedAt: timestamp,
        });
      await repo.appendEvent(taskId, "run.started", {
        runId: run.id,
        kind,
        messageIds,
        startedAt: timestamp,
      });
      return run;
    });
  }

  private async requireRun(
    repo: ResearchRepository,
    taskId: string,
    id: string,
  ): Promise<WorkRun> {
    idSchema.parse(id);
    const run = (await repo.listEntities<WorkRun>(taskId, "work_runs")).find(
      (item) => item.id === id,
    );
    if (!run) throw missing("工作轮次");
    return run;
  }

  async finishRun(
    taskId: string,
    runId: string,
    input: {
      status: Exclude<WorkRun["status"], "running">;
      summary?: string;
      activity?: string;
      failure?: WorkRunFailure | null;
    },
  ): Promise<WorkRun> {
    const patch = z
      .object({
        status: z.enum(["completed", "waiting_user", "interrupted", "failed"]),
        summary: z.string().max(12000).optional(),
        activity: z.string().max(1500).optional(),
        failure: WorkRunFailure.nullable().optional(),
      })
      .parse(input);
    return this.serial(taskId, async (repo) => {
      const run = await this.requireRun(repo, taskId, runId);
      if (run.status !== "running") {
        if (run.status === patch.status) return run;
        throw conflict(
          "RUN_ALREADY_FINISHED",
          "这轮工作已经结束，不能修改结束状态。",
        );
      }
      const timestamp = this.now().toISOString();
      const updated: WorkRun = {
        ...run,
        ...patch,
        updatedAt: timestamp,
        endedAt: timestamp,
      };
      await repo.saveEntity("work_runs", updated);
      const messages = await repo.listEntities<ConversationMessage>(
        taskId,
        "conversation_messages",
      );
      for (const message of messages.filter(
        (item) => item.runId === runId && item.status === "processing",
      )) {
        const retry =
          patch.status === "interrupted" || patch.status === "failed";
        await repo.saveEntity("conversation_messages", {
          ...message,
          status: retry
            ? message.priority === "queued"
              ? "queued"
              : "received"
            : "handled",
          runId: retry ? null : runId,
          updatedAt: timestamp,
        });
      }
      await repo.appendEvent(taskId, "run.finished", {
        runId,
        status: updated.status,
        summary: updated.summary,
        activity: updated.activity,
        endedAt: timestamp,
        ...(updated.failure ? { failure: updated.failure } : {}),
      });
      return updated;
    });
  }

  async activity(taskId: string, runId: string, text: string): Promise<void> {
    const value = z.string().trim().min(1).parse(text);
    // Activity is a display summary; full commands and queries live in tool events.
    // Avoid leaving half of a UTF-16 surrogate pair at the truncation boundary.
    const activity =
      value.length <= 1500
        ? value
        : `${value.slice(0, 1499).replace(/[\uD800-\uDBFF]$/u, "")}…`;
    await this.serial(taskId, async (repo) => {
      const run = await this.requireRun(repo, taskId, runId);
      if (run.status !== "running")
        throw conflict("RUN_ALREADY_FINISHED", "这轮工作已经结束。");
      await repo.saveEntity("work_runs", {
        ...run,
        activity,
        updatedAt: this.now().toISOString(),
      });
      await repo.appendEvent(taskId, "run.activity", { runId, activity });
    });
  }

  async reply(
    taskId: string,
    runId: string,
    input: {
      content: string;
      phase: "commentary" | "delivery";
      artifactIds?: string[];
      itemId?: string | null;
    },
  ): Promise<ConversationMessage> {
    const value = z
      .object({
        content: z.string().trim().min(1).max(100000),
        phase: z.enum(["commentary", "delivery"]),
        artifactIds: z.array(idSchema).max(20).default([]),
        itemId: z.string().trim().min(1).max(300).nullable().optional(),
      })
      .parse(input);
    return this.serial(taskId, async (repo) => {
      const run = await this.requireRun(repo, taskId, runId);
      if (run.status !== "running")
        throw conflict(
          "RUN_ALREADY_FINISHED",
          "不能向已结束的工作轮次添加回答。",
        );
      const deliveries = await repo.listEntities<ResearchDelivery>(
        taskId,
        "research_deliveries",
      );
      if (
        value.artifactIds.some(
          (id) => !deliveries.some((delivery) => delivery.id === id),
        )
      )
        throw missing("成果链接");
      const timestamp = this.now().toISOString();
      const message: ConversationMessage = {
        ...value,
        id: randomUUID(),
        taskId,
        role: "assistant",
        priority: "immediate",
        status: "handled",
        runId,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      await repo.saveEntity("conversation_messages", message);
      await repo.appendEvent(taskId, "message.assistant", {
        text: message.content,
        messageId: message.id,
        ...(message.itemId ? { itemId: message.itemId } : {}),
        phase: message.phase,
        runId,
        artifactIds: message.artifactIds,
      });
      return message;
    });
  }

  private async supersedeDraftPlans(
    repo: ResearchRepository,
    taskId: string,
  ): Promise<void> {
    const plans = await repo.listEntities<ResearchPlan>(
      taskId,
      "research_plans",
    );
    for (const plan of plans.filter((item) => item.status === "draft"))
      await repo.saveEntity("research_plans", {
        ...plan,
        status: "superseded" as const,
      });
  }

  async ask(
    taskId: string,
    runId: string,
    input: AskUserInput,
  ): Promise<UserQuestions> {
    const value = AskUserInput.parse(input);
    if (
      new Set(value.questions.map((question) => question.id)).size !==
      value.questions.length
    )
      throw conflict("DUPLICATE_QUESTIONS", "问题编号不能重复。");
    return this.serial(taskId, async (repo, task) => {
      if (task.status === "cancelled")
        throw conflict("TASK_CANCELLED", "研究已取消，不能继续提出问题。");
      const run = await this.requireRun(repo, taskId, runId);
      if (run.status !== "running")
        throw conflict("RUN_ALREADY_FINISHED", "这轮工作已经结束。");
      const pending = (
        await repo.listEntities<UserQuestions>(taskId, "user_questions")
      ).find((question) => question.status === "pending");
      if (pending) {
        if (same(AskUserInput.parse(pending), value)) return pending;
        throw conflict(
          "QUESTIONS_ALREADY_PENDING",
          "请先处理当前等待回答的问题。",
        );
      }
      const question: UserQuestions = {
        ...value,
        id: randomUUID(),
        taskId,
        runId,
        status: "pending",
        answers: {},
        createdAt: this.now().toISOString(),
        answeredAt: null,
        submissionId: null,
      };
      // A new clarification changes the inputs to an unapproved plan.
      await this.supersedeDraftPlans(repo, taskId);
      await repo.saveEntity("user_questions", question);
      await repo.updateTask(taskId, {
        status: "waiting_user",
        phase: "等待回答",
      });
      await repo.appendEvent(taskId, "conversation.questions", {
        questionId: question.id,
        runId,
        title: value.title,
      });
      return question;
    });
  }

  async answer(
    taskId: string,
    id: string,
    input: { answers: Record<string, string>; submissionId: string },
  ): Promise<{ question: UserQuestions; changed: boolean }> {
    idSchema.parse(id);
    const value = z
      .object({
        answers: z.record(z.string().trim().min(1).max(12000)),
        submissionId: idSchema,
      })
      .parse(input);
    return this.serial(taskId, async (repo) => {
      const question = (
        await repo.listEntities<UserQuestions>(taskId, "user_questions")
      ).find((item) => item.id === id);
      if (!question) throw missing("问题");
      const keys = question.questions.map((item) => item.id);
      if (
        Object.keys(value.answers).length !== keys.length ||
        keys.some((key) => !Object.hasOwn(value.answers, key))
      )
        throw new DomainError(
          "INCOMPLETE_ANSWERS",
          "请回答本轮全部问题，并删除不属于本轮的问题编号。",
        );
      const identical = keys.every(
        (key) => question.answers[key] === value.answers[key],
      );
      if (question.status === "answered") {
        if (question.submissionId === value.submissionId && identical)
          return { question, changed: false };
        throw conflict(
          "QUESTIONS_ALREADY_ANSWERED",
          "本轮回答已提交。需要补充内容时，请在对话中发送新消息。",
        );
      }
      if (question.status !== "pending")
        throw conflict(
          "QUESTIONS_SUPERSEDED",
          "这组问题已经失效，请查看当前问题。",
        );
      const updated: UserQuestions = {
        ...question,
        ...value,
        status: "answered",
        answeredAt: this.now().toISOString(),
      };
      // Also recover questions persisted alongside a draft by older versions.
      await this.supersedeDraftPlans(repo, taskId);
      await repo.saveEntity("user_questions", updated);
      await this.schedule(repo, taskId);
      await repo.appendEvent(taskId, "conversation.answered", {
        questionId: id,
        submissionId: value.submissionId,
        answers: value.answers,
      });
      return { question: updated, changed: true };
    });
  }

  private validatePlan(content: PlanContent): void {
    if (
      new Set(content.steps.map((step) => step.id)).size !==
      content.steps.length
    )
      throw new DomainError("DUPLICATE_PLAN_STEPS", "研究步骤的编号不能重复。");
  }

  private async assertScope(
    repo: ResearchRepository,
    taskId: string,
    plans: ResearchPlan[],
    content: PlanContent,
  ): Promise<void> {
    const baseline =
      plans
        .filter((plan) => plan.status === "approved")
        .sort((a, b) => b.version - a.version)[0] ?? plans.at(-1);
    if (!baseline || baseline.scope.trim() === content.scope.trim()) return;
    const [criteria, consensus] = await Promise.all([
      repo.listEntities(taskId, "criteria"),
      repo.listEntities(taskId, "consensus"),
    ]);
    if (criteria.length || consensus.length)
      throw new DomainError(
        "RESEARCH_SCOPE_FROZEN",
        "研究范围已经随评估标准或共识记录冻结。请创建关联的后续研究来改变范围；现有研究和成果会保留。",
        { parentTaskId: taskId },
        409,
      );
  }

  private async saveDraft(
    repo: ResearchRepository,
    taskId: string,
    runId: string | null,
    value: PlanContent,
    editedBy: "agent" | "user",
    plans: ResearchPlan[],
  ): Promise<ResearchPlan> {
    if ((await repo.getTask(taskId))?.status === "cancelled")
      throw conflict("TASK_CANCELLED", "研究已取消，不能继续修改研究计划。");
    await this.assertScope(repo, taskId, plans, value);
    const plan: ResearchPlan = {
      ...value,
      id: randomUUID(),
      taskId,
      runId,
      version: Math.max(0, ...plans.map((item) => item.version)) + 1,
      status: "draft",
      createdAt: this.now().toISOString(),
      approvedAt: null,
      editedBy,
    };
    for (const previous of plans.filter((item) => item.status === "draft"))
      await repo.saveEntity("research_plans", {
        ...previous,
        status: "superseded" as const,
      });
    await repo.saveEntity("research_plans", plan);
    await repo.updateTask(taskId, {
      status: "waiting_user",
      phase: "等待确认研究计划",
    });
    await repo.appendEvent(taskId, "conversation.plan", {
      planId: plan.id,
      runId,
      version: plan.version,
      editedBy,
    });
    return plan;
  }

  async proposePlan(
    taskId: string,
    runId: string,
    input: PlanContent,
  ): Promise<ResearchPlan> {
    const value = PlanContent.parse(input);
    this.validatePlan(value);
    return this.serial(taskId, async (repo) => {
      const run = await this.requireRun(repo, taskId, runId);
      if (run.status !== "running")
        throw conflict("RUN_ALREADY_FINISHED", "这轮工作已经结束。");
      const questions = await repo.listEntities<UserQuestions>(
        taskId,
        "user_questions",
      );
      if (questions.some((question) => question.status === "pending"))
        throw conflict(
          "QUESTIONS_ALREADY_PENDING",
          "请先回答当前问题，再生成研究计划。",
        );
      const plans = await repo.listEntities<ResearchPlan>(
        taskId,
        "research_plans",
      );
      const latest = plans.sort((a, b) => a.version - b.version).at(-1);
      if (latest?.status === "draft" && same(contentOf(latest), value))
        return latest;
      return this.saveDraft(repo, taskId, runId, value, "agent", plans);
    });
  }

  async editPlan(
    taskId: string,
    id: string,
    input: { version: number; content: PlanContent },
  ): Promise<ResearchPlan> {
    idSchema.parse(id);
    const value = z
      .object({ version: z.number().int().positive(), content: PlanContent })
      .parse(input);
    this.validatePlan(value.content);
    return this.serial(taskId, async (repo) => {
      const plans = (
        await repo.listEntities<ResearchPlan>(taskId, "research_plans")
      ).sort((a, b) => a.version - b.version);
      const plan = plans.find((item) => item.id === id);
      if (!plan) throw missing("研究计划");
      if (
        plans.at(-1)?.id !== id ||
        plan.version !== value.version ||
        plan.status === "superseded"
      )
        throw conflict(
          "STALE_PLAN",
          "研究计划已有新版本，请刷新后编辑最新版本。",
        );
      if (plan.status !== "draft")
        throw conflict(
          "PLAN_NOT_EDITABLE",
          "已确认的研究计划不能直接编辑。请在对话中说明修改要求，助手会提供新的待确认计划。",
        );
      const runs = await repo.listEntities<WorkRun>(taskId, "work_runs");
      if (
        runs.some(
          (run) =>
            run.status === "running" &&
            ["research", "review"].includes(run.kind),
        )
      )
        throw conflict(
          "PLAN_RESEARCH_ACTIVE",
          "研究或复核正在执行，请先在对话中提出计划修改要求。",
        );
      if (same(contentOf(plan), value.content)) return plan;
      return this.saveDraft(repo, taskId, null, value.content, "user", plans);
    });
  }

  async approvePlan(
    taskId: string,
    id: string,
    version: number,
  ): Promise<{ plan: ResearchPlan; changed: boolean }> {
    idSchema.parse(id);
    z.number().int().positive().parse(version);
    return this.serial(taskId, async (repo) => {
      const plans = (
        await repo.listEntities<ResearchPlan>(taskId, "research_plans")
      ).sort((a, b) => a.version - b.version);
      const plan = plans.find((item) => item.id === id);
      if (!plan) throw missing("研究计划");
      if (
        plans.at(-1)?.id !== id ||
        plan.version !== version ||
        plan.status === "superseded"
      )
        throw conflict(
          "STALE_PLAN",
          "研究计划已有新版本，请确认当前显示的最新版本。",
        );
      if (plan.status === "approved") return { plan, changed: false };
      const questions = await repo.listEntities<UserQuestions>(
        taskId,
        "user_questions",
      );
      if (questions.some((question) => question.status === "pending"))
        throw conflict(
          "QUESTIONS_ALREADY_PENDING",
          "请先回答当前问题，再确认研究计划。",
        );
      const updated: ResearchPlan = {
        ...plan,
        status: "approved",
        approvedAt: this.now().toISOString(),
      };
      await repo.saveEntity("research_plans", updated);
      await this.schedule(repo, taskId);
      await repo.appendEvent(taskId, "conversation.plan_approved", {
        planId: id,
        version,
      });
      return { plan: updated, changed: true };
    });
  }

  private snapshot(
    bundle: ResearchBundle,
    input: DeliveryInput,
  ): { contentMarkdown: string; evidenceIds: string[] } {
    if (input.kind === "report") {
      if (input.entityId)
        throw new DomainError(
          "REPORT_ENTITY_ID",
          "报告成果不接受其他研究实体编号。",
        );
      if (!bundle.task.reportMarkdown.trim())
        throw new DomainError(
          "REPORT_NOT_READY",
          "请先保存研究报告，再交付报告成果。",
        );
      return {
        contentMarkdown: bundle.task.reportMarkdown,
        evidenceIds: assertReportCitations(
          bundle.task.reportMarkdown,
          bundle.evidence,
        ).evidenceIds,
      };
    }
    if (!input.entityId)
      throw new DomainError(
        "DELIVERY_ENTITY_REQUIRED",
        "请指定需要交付的研究记录。",
      );
    if (input.kind === "consensus") {
      const item = bundle.consensus.find(
        (record) => record.id === input.entityId,
      );
      if (!item) throw missing("共识记录");
      return {
        contentMarkdown: [
          `# ${input.title}`,
          item.summary,
          `## 研究问题\n\n${item.question}`,
          `## 样本范围\n\n${item.samplingRules}`,
          "## 观点分布",
          ...item.positions.map(
            (position) =>
              `### ${position.subject ?? position.label}\n\n${position.label}\n\n涉及主体：${position.actors.join("、")}`,
          ),
          `## 局限\n\n${item.limitations.map((text) => `- ${text}`).join("\n")}`,
          ...item.evidenceIds.map((id) => `[evidence:${id}]`),
        ].join("\n\n"),
        evidenceIds: item.evidenceIds,
      };
    }
    if (input.kind === "hypothesis") {
      const item = bundle.hypotheses.find(
        (record) => record.id === input.entityId,
      );
      if (!item) throw missing("洞察记录");
      const evidenceIds = [
        ...new Set([
          ...item.evidenceIds,
          ...item.counterEvidenceIds,
          ...(item.resolution?.evidenceIds ?? []),
        ]),
      ];
      return {
        contentMarkdown: [
          `# ${item.title}`,
          item.statement,
          `## 与共识的差异\n\n${item.divergence}`,
          `## 作用机制\n\n${item.mechanism}`,
          `## 反向证据检查\n\n${item.counterEvidenceSearch}`,
          `## 验证条件\n\n${item.falsifier}`,
          `## 预测\n\n${item.prediction}\n\n验证日期：${item.resolutionDate}`,
          ...(item.outcome ? [`## 验证结果\n\n${item.outcome}`] : []),
          ...evidenceIds.map((id) => `[evidence:${id}]`),
        ].join("\n\n"),
        evidenceIds,
      };
    }
    const item = bundle.assessments.find(
      (record) => record.id === input.entityId,
    );
    if (!item) throw missing("质量检查记录");
    const evidenceIds = [
      ...new Set(item.findings.flatMap((finding) => finding.evidenceIds)),
    ];
    return {
      contentMarkdown: [
        `# ${input.title}`,
        `检查结果：${item.passed ? "通过" : "需要改进"}`,
        `对应研究修订：${item.revision}`,
        ...item.dimensions.map(
          (dimension) =>
            `## ${dimension.label}\n\n得分：${dimension.score}/4\n\n${dimension.reason}`,
        ),
        "## 检查发现",
        ...item.findings.map((finding) => `- ${finding.message}`),
        "## 建议操作",
        ...item.suggestedActions.map((action) => `- ${action}`),
        ...evidenceIds.map((id) => `[evidence:${id}]`),
      ].join("\n\n"),
      evidenceIds,
    };
  }

  async deliver(
    taskId: string,
    runId: string | null,
    input: DeliveryInput,
  ): Promise<ResearchDelivery> {
    const value = DeliveryInput.parse(input);
    return this.serial(taskId, async (repo, task) => {
      if (runId) {
        const run = await this.requireRun(repo, taskId, runId);
        if (run.status !== "running")
          throw conflict("RUN_ALREADY_FINISHED", "这轮工作已经结束。");
      } else if (
        (await this.read(repo, task)).mode !== "legacy" &&
        !(await repo.getSetting?.(`evaluation-task:${taskId}`))
      ) {
        throw conflict(
          "DELIVERY_RUN_REQUIRED",
          "交付成果需要关联当前工作轮次。",
        );
      }
      const bundle = await repo.getBundle(taskId);
      const snapshot = this.snapshot(bundle, value);
      const versions = (
        await repo.listEntities<ResearchDelivery>(taskId, "research_deliveries")
      )
        .filter(
          (item) =>
            item.kind === value.kind && item.entityId === value.entityId,
        )
        .sort((a, b) => a.version - b.version);
      const latest = versions.at(-1);
      if (
        latest?.runId === runId &&
        latest.title === value.title &&
        latest.summary === value.summary &&
        latest.contentMarkdown === snapshot.contentMarkdown
      )
        return latest;
      const delivery: ResearchDelivery = {
        ...value,
        ...snapshot,
        id: randomUUID(),
        taskId,
        runId,
        version: (latest?.version ?? 0) + 1,
        createdAt: this.now().toISOString(),
        taskRevision: bundle.task.revision,
      };
      await repo.saveEntity("research_deliveries", delivery);
      await repo.appendEvent(taskId, "conversation.delivery", {
        deliveryId: delivery.id,
        runId,
        kind: delivery.kind,
        version: delivery.version,
        title: delivery.title,
      });
      return delivery;
    });
  }

  async getDelivery(taskId: string, id: string): Promise<ResearchDelivery> {
    idSchema.parse(id);
    return this.serial(taskId, async (repo) => {
      const delivery = (
        await repo.listEntities<ResearchDelivery>(taskId, "research_deliveries")
      ).find((item) => item.id === id);
      if (!delivery) throw missing("成果版本");
      return delivery;
    });
  }
}
