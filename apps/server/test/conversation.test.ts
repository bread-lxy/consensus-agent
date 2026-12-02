import { randomUUID } from "node:crypto";
import type {
  AskUserInput,
  ConversationMessage,
  PlanContent,
  ResearchPlan,
  WorkRun,
} from "@consensus/contracts";
import { describe, expect, it } from "vitest";
import { ConversationService } from "../src/conversation.js";
import { MemoryRepository, makeTask, NOW } from "./domain-fixtures.js";

const planContent: PlanContent = {
  title: "需求变化研究计划",
  objective: "判断公开资料中的需求预期与分歧",
  scope: "2026年全球乘用车需求",
  steps: [
    {
      id: "sources",
      title: "阅读原始资料",
      description: "核查披露资料的统计期间与口径",
    },
  ],
  deliverables: ["研究报告与可验证的判断"],
  constraints: ["使用公开来源"],
};
const questionInput: AskUserInput = {
  title: "确认研究用途",
  reason: "研究用途决定资料范围和交付内容。",
  questions: [
    {
      id: "purpose",
      prompt: "这次研究主要用于什么？",
      options: [
        { label: "行业学习", description: "解释产业结构和核心变量。" },
        { label: "经营分析", description: "比较需求、竞争和经营指标。" },
      ],
    },
  ],
};
class MessageRepository extends MemoryRepository {
  async listMessages(taskId: string) {
    return structuredClone(
      this.events.filter(
        (event) =>
          event.taskId === taskId &&
          ["message.user", "message.assistant"].includes(event.type),
      ),
    );
  }
}
async function setup() {
  const repo = new MessageRepository();
  const task = await makeTask(repo, {
    status: "queued",
    interactionMode: "interactive",
  });
  const service = new ConversationService(repo, { now: () => NOW });
  return { repo, task, service };
}
async function userMessage(
  service: ConversationService,
  taskId: string,
  priority: "immediate" | "queued" = "immediate",
) {
  return (
    await service.acceptMessage(taskId, {
      id: randomUUID(),
      content: "请核查行业需求变化。",
      priority,
    })
  ).message;
}

describe("durable research conversation", () => {
  it("does not invent runs, deliveries, or structured messages for legacy history", async () => {
    const repo = new MessageRepository();
    const task = await makeTask(repo);
    await repo.appendEvent(task.id, "message.user", { text: "旧研究问题" });
    await repo.appendEvent(task.id, "message.assistant", {
      text: "旧研究回答",
    });
    const service = new ConversationService(repo);
    const state = await service.state(task.id);
    expect(state.mode).toBe("legacy");
    expect(
      state.messages.map((message) => [message.phase, message.runId]),
    ).toEqual([
      ["legacy", null],
      ["legacy", null],
    ]);
    expect(state.runs).toEqual([]);
    expect(state.deliveries).toEqual([]);
    expect(await repo.listEntities(task.id, "conversation_messages")).toEqual(
      [],
    );
  });

  it("recognizes an interactive task before its initial message has been saved", async () => {
    const { service, task } = await setup();
    expect(await service.state(task.id)).toMatchObject({
      mode: "interactive",
      stage: "clarification",
    });
  });

  it("accepts concurrent retries once and deduplicates compatibility events", async () => {
    const { repo, task, service } = await setup();
    const otherWorker = new ConversationService(repo, { now: () => NOW });
    const input = {
      id: randomUUID(),
      content: "需要公开信息支持的行业分析",
      priority: "immediate" as const,
    };
    const results = await Promise.all([
      service.acceptMessage(task.id, input),
      otherWorker.acceptMessage(task.id, input),
    ]);
    expect(results.filter((result) => result.changed)).toHaveLength(1);
    expect(
      repo.events.filter((event) => event.type === "message.user"),
    ).toHaveLength(1);
    expect((await service.state(task.id)).messages).toHaveLength(1);
    await expect(
      service.acceptMessage(task.id, { ...input, content: "不同的内容" }),
    ).rejects.toMatchObject({ code: "MESSAGE_ID_REUSED", statusCode: 409 });
    expect((await repo.getTask(task.id))?.revision).toBe(task.revision);
  });

  it("promotes or withdraws queued messages only before a run claims them", async () => {
    const { task, service } = await setup();
    const first = await userMessage(service, task.id, "queued");
    expect(
      await service.updateMessage(task.id, first.id, { priority: "immediate" }),
    ).toMatchObject({ priority: "immediate", status: "received" });
    const run = await service.startRun(task.id, "reply", [first.id]);
    await expect(
      service.updateMessage(task.id, first.id, { status: "withdrawn" }),
    ).rejects.toMatchObject({ code: "MESSAGE_ALREADY_PROCESSING" });
    const second = await userMessage(service, task.id, "queued");
    await service.updateMessage(task.id, second.id, { status: "withdrawn" });
    await service.finishRun(task.id, run.id, { status: "completed" });
    expect(
      (await service.state(task.id)).messages.map((message) => message.status),
    ).toEqual(["handled", "withdrawn"]);
    await expect(
      service.startRun(task.id, "reply", [second.id]),
    ).rejects.toMatchObject({ code: "MESSAGE_NOT_PENDING" });
  });

  it("bounds activity summaries without splitting Unicode and still rejects blank updates", async () => {
    const { task, service } = await setup();
    const run = await service.startRun(task.id, "research");
    await service.activity(task.id, run.id, "a".repeat(1498) + "😀" + "x");
    expect((await service.state(task.id)).runs[0]?.activity).toBe(
      "a".repeat(1498) + "…",
    );
    await expect(service.activity(task.id, run.id, "  ")).rejects.toThrow();
    await service.activity(task.id, run.id, "正在核查来源日期");
    expect((await service.state(task.id)).runs[0]?.activity).toBe(
      "正在核查来源日期",
    );
  });

  it("preserves input after interruption and prevents two active work rounds", async () => {
    const { task, service } = await setup();
    const immediate = await userMessage(service, task.id);
    const queued = await userMessage(service, task.id, "queued");
    const run = await service.startRun(task.id, "research", [
      immediate.id,
      queued.id,
    ]);
    await expect(service.startRun(task.id, "reply")).rejects.toMatchObject({
      code: "RUN_ALREADY_ACTIVE",
    });
    await service.activity(task.id, run.id, "正在核查来源的统计口径");
    await service.finishRun(task.id, run.id, {
      status: "interrupted",
      summary: "先处理新消息",
    });
    const state = await service.state(task.id);
    expect(state.activeRunId).toBeNull();
    expect(
      state.messages.map((message) => [message.status, message.runId]),
    ).toEqual([
      ["received", null],
      ["queued", null],
    ]);
    expect(state.runs[0]).toMatchObject({
      status: "interrupted",
      activity: "正在核查来源的统计口径",
    });
    const resumed = await service.startRun(task.id, "reply", [
      immediate.id,
      queued.id,
    ]);
    await service.finishRun(task.id, resumed.id, { status: "completed" });
    expect(
      (await service.state(task.id)).messages.every(
        (message) => message.status === "handled",
      ),
    ).toBe(true);
  });

  it("keeps questions pending across service restarts and validates idempotent answers", async () => {
    const { repo, task, service } = await setup();
    const message = await userMessage(service, task.id);
    const run = await service.startRun(task.id, "clarification", [message.id]);
    const question = await service.ask(task.id, run.id, questionInput);
    expect((await service.state(task.id)).activeRunId).toBe(run.id);
    await service.reply(task.id, run.id, {
      content: "请选择研究用途，也可以填写自己的要求。",
      phase: "delivery",
    });
    await service.finishRun(task.id, run.id, { status: "waiting_user" });
    const restarted = new ConversationService(repo);
    expect(await restarted.state(task.id)).toMatchObject({
      stage: "awaiting_answers",
      pendingQuestionId: question.id,
    });
    const submission = {
      submissionId: randomUUID(),
      answers: { purpose: "比较企业经营表现，关注订单和销量。" },
    };
    await expect(
      restarted.answer(task.id, question.id, { ...submission, answers: {} }),
    ).rejects.toMatchObject({ code: "INCOMPLETE_ANSWERS" });
    expect(
      (await restarted.answer(task.id, question.id, submission)).changed,
    ).toBe(true);
    expect(
      (await restarted.answer(task.id, question.id, submission)).changed,
    ).toBe(false);
    await expect(
      restarted.answer(task.id, question.id, {
        ...submission,
        answers: { purpose: "修改回答" },
      }),
    ).rejects.toMatchObject({ code: "QUESTIONS_ALREADY_ANSWERED" });
    expect((await restarted.state(task.id)).stage).toBe("planning");
    expect((await repo.getTask(task.id))?.status).toBe("queued");
    expect(
      repo.events.filter((event) => event.type === "conversation.answered"),
    ).toHaveLength(1);
  });

  it("replaces an unapproved draft after clarification while preserving user edits", async () => {
    const { task, service } = await setup();
    const planning = await service.startRun(task.id, "planning");
    const draft = await service.proposePlan(task.id, planning.id, planContent);
    await service.finishRun(task.id, planning.id, { status: "waiting_user" });
    const edited = await service.editPlan(task.id, draft.id, {
      version: draft.version,
      content: { ...planContent, constraints: ["仅使用公司公告"] },
    });
    const reply = await service.startRun(task.id, "reply");
    const question = await service.ask(task.id, reply.id, questionInput);
    await service.finishRun(task.id, reply.id, { status: "waiting_user" });
    expect((await service.state(task.id)).plans.at(-1)).toEqual({
      ...edited,
      status: "superseded",
    });
    await expect(
      service.approvePlan(task.id, edited.id, edited.version),
    ).rejects.toMatchObject({ code: "STALE_PLAN" });
    await service.answer(task.id, question.id, {
      submissionId: randomUUID(),
      answers: { purpose: "经营分析，比较订单兑现情况" },
    });
    expect((await service.state(task.id)).stage).toBe("planning");
    const revision = await service.startRun(task.id, "planning");
    const next = await service.proposePlan(task.id, revision.id, {
      ...planContent,
      objective: "比较订单兑现情况",
      constraints: edited.constraints,
    });
    expect(next).toMatchObject({ version: 3, status: "draft" });
    expect((await service.state(task.id)).stage).toBe("awaiting_plan");
  });

  it("resumes planning when answering a question saved alongside an older draft", async () => {
    const { repo, task, service } = await setup();
    const planning = await service.startRun(task.id, "planning");
    const draft = await service.proposePlan(task.id, planning.id, planContent);
    await service.finishRun(task.id, planning.id, { status: "waiting_user" });
    const reply = await service.startRun(task.id, "reply");
    const question = await service.ask(task.id, reply.id, questionInput);
    await service.finishRun(task.id, reply.id, { status: "waiting_user" });
    // Previous versions left the original plan approvable while asking questions.
    await repo.saveEntity("research_plans", draft);
    const restarted = new ConversationService(repo);
    const submission = {
      submissionId: randomUUID(),
      answers: { purpose: "经营分析" },
    };
    await restarted.answer(task.id, question.id, submission);
    expect(
      (await restarted.answer(task.id, question.id, submission)).changed,
    ).toBe(false);
    expect(await restarted.state(task.id)).toMatchObject({
      stage: "planning",
      pendingQuestionId: null,
      plans: [{ ...draft, status: "superseded" }],
    });
    expect(
      repo.events.filter((event) => event.type === "conversation.answered"),
    ).toHaveLength(1);
  });

  it("preserves an approved plan when research needs a further answer", async () => {
    const { task, service } = await setup();
    const planning = await service.startRun(task.id, "planning");
    const draft = await service.proposePlan(task.id, planning.id, planContent);
    const approved = await service.approvePlan(
      task.id,
      draft.id,
      draft.version,
    );
    await service.finishRun(task.id, planning.id, { status: "completed" });
    const research = await service.startRun(task.id, "research");
    const question = await service.ask(task.id, research.id, questionInput);
    await service.finishRun(task.id, research.id, { status: "waiting_user" });
    await service.answer(task.id, question.id, {
      submissionId: randomUUID(),
      answers: { purpose: "经营分析" },
    });
    expect(await service.state(task.id)).toMatchObject({
      stage: "research",
      plans: [approved.plan],
    });
  });

  it("versions edited plans and rejects approval from a stale browser", async () => {
    const { repo, task, service } = await setup();
    const run = await service.startRun(task.id, "planning");
    const first = await service.proposePlan(task.id, run.id, planContent);
    await service.finishRun(task.id, run.id, { status: "waiting_user" });
    const edited = await service.editPlan(task.id, first.id, {
      version: first.version,
      content: {
        ...planContent,
        constraints: [...planContent.constraints, "比较两个独立数据来源"],
      },
    });
    expect(edited).toMatchObject({
      version: 2,
      editedBy: "user",
      status: "draft",
    });
    await expect(
      service.approvePlan(task.id, first.id, first.version),
    ).rejects.toMatchObject({ code: "STALE_PLAN" });
    expect(
      (await service.approvePlan(task.id, edited.id, edited.version)).changed,
    ).toBe(true);
    expect(
      (await service.approvePlan(task.id, edited.id, edited.version)).changed,
    ).toBe(false);
    expect((await service.state(task.id)).stage).toBe("research");
    expect((await repo.getTask(task.id))?.status).toBe("queued");
    expect((await repo.getTask(task.id))?.revision).toBe(task.revision);
    expect(
      await repo.listEntities<ResearchPlan>(task.id, "research_plans"),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: first.id, status: "superseded" }),
      ]),
    );
  });

  it("requires a new agent draft before editing approved plans and preserves frozen scope", async () => {
    const { repo, task, service } = await setup();
    const run = await service.startRun(task.id, "planning");
    const first = await service.proposePlan(task.id, run.id, planContent);
    await service.approvePlan(task.id, first.id, first.version);
    await repo.saveEntity("criteria", { id: randomUUID(), taskId: task.id });
    await expect(
      service.editPlan(task.id, first.id, { version: 1, content: planContent }),
    ).rejects.toMatchObject({ code: "PLAN_NOT_EDITABLE" });
    await expect(
      service.proposePlan(task.id, run.id, {
        ...planContent,
        scope: "2030年美国商用车需求",
      }),
    ).rejects.toMatchObject({
      code: "RESEARCH_SCOPE_FROZEN",
      statusCode: 409,
      details: { parentTaskId: task.id },
    });
    const second = await service.proposePlan(task.id, run.id, {
      ...planContent,
      deliverables: [...planContent.deliverables, "数据口径说明"],
    });
    await expect(
      service.editPlan(task.id, second.id, {
        version: 2,
        content: { ...planContent, scope: "新的研究范围" },
      }),
    ).rejects.toMatchObject({ code: "RESEARCH_SCOPE_FROZEN" });
    const third = await service.editPlan(task.id, second.id, {
      version: 2,
      content: {
        ...planContent,
        deliverables: [...planContent.deliverables, "逐项数据口径说明"],
      },
    });
    expect(third.version).toBe(3);
    expect(
      (await service.state(task.id)).plans.find((plan) => plan.id === first.id)
        ?.status,
    ).toBe("approved");
    expect((await service.state(task.id)).stage).toBe("awaiting_plan");
  });

  it("does not overwrite cancellation when an in-flight tool tries to ask or present a plan", async () => {
    const { repo, task, service } = await setup();
    const run = await service.startRun(task.id, "planning");
    await repo.withTaskTransaction(task.id, (tx) =>
      tx.updateTask(task.id, { status: "cancelled" }),
    );
    await expect(
      service.ask(task.id, run.id, questionInput),
    ).rejects.toMatchObject({ code: "TASK_CANCELLED" });
    await expect(
      service.proposePlan(task.id, run.id, planContent),
    ).rejects.toMatchObject({ code: "TASK_CANCELLED" });
    expect((await repo.getTask(task.id))?.status).toBe("cancelled");
    expect(await repo.listEntities(task.id, "user_questions")).toEqual([]);
    expect(await repo.listEntities(task.id, "research_plans")).toEqual([]);
  });

  it.each(["research", "review"] as const)(
    "does not edit a draft during an active %s run",
    async (kind) => {
      const { task, service } = await setup();
      const planning = await service.startRun(task.id, "planning");
      const plan = await service.proposePlan(task.id, planning.id, planContent);
      await service.finishRun(task.id, planning.id, { status: "waiting_user" });
      const active = await service.startRun(task.id, kind);
      await expect(
        service.editPlan(task.id, plan.id, {
          version: plan.version,
          content: {
            ...planContent,
            constraints: ["补充统计口径核查"],
          },
        }),
      ).rejects.toMatchObject({ code: "PLAN_RESEARCH_ACTIVE" });
      expect((await service.state(task.id)).plans).toHaveLength(1);
      await service.finishRun(task.id, active.id, { status: "interrupted" });
      expect(
        (
          await service.editPlan(task.id, plan.id, {
            version: plan.version,
            content: {
              ...planContent,
              constraints: ["补充统计口径核查"],
            },
          })
        ).version,
      ).toBe(2);
    },
  );

  it("snapshots actual report content and retains exact historical versions", async () => {
    const { repo, task, service } = await setup();
    const run = await service.startRun(task.id, "research");
    await repo.updateTask(task.id, {
      reportMarkdown: "# 首次报告\n\n当时的判断。",
    });
    const first = await service.deliver(task.id, run.id, {
      kind: "report",
      title: "研究报告",
      summary: "首次交付",
    });
    await repo.updateTask(task.id, {
      reportMarkdown: "# 更新报告\n\n补充核查后的判断。",
      revision: task.revision + 1,
    });
    const second = await service.deliver(task.id, run.id, {
      kind: "report",
      title: "研究报告",
      summary: "补充核查",
    });
    expect([first.version, second.version]).toEqual([1, 2]);
    expect((await service.getDelivery(task.id, first.id)).contentMarkdown).toBe(
      "# 首次报告\n\n当时的判断。",
    );
    expect((await service.getDelivery(task.id, second.id)).taskRevision).toBe(
      task.revision + 1,
    );
    const reply = await service.reply(task.id, run.id, {
      content: "报告已更新。",
      phase: "delivery",
      artifactIds: [second.id],
      itemId: "agent-item-1",
    });
    expect(reply.artifactIds).toEqual([second.id]);
    expect(reply.itemId).toBe("agent-item-1");
    expect(repo.events.at(-1)).toMatchObject({
      type: "message.assistant",
      data: { messageId: reply.id, itemId: "agent-item-1" },
    });
    expect(
      (await service.state(task.id)).messages.filter(
        (message) => message.id === reply.id,
      ),
    ).toHaveLength(1);
    await expect(
      service.reply(task.id, run.id, {
        content: "无效链接",
        phase: "delivery",
        artifactIds: [randomUUID()],
      }),
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it("rejects cross-task artifacts and selections with the wrong snapshot version", async () => {
    const { repo, task, service } = await setup();
    const run = await service.startRun(task.id, "research");
    await repo.updateTask(task.id, {
      reportMarkdown: "# 报告\n\n**用户可选的文字**",
    });
    const delivery = await service.deliver(task.id, run.id, {
      kind: "report",
      title: "报告",
      summary: "摘要",
    });
    const other = await makeTask(repo);
    await expect(
      service.getDelivery(other.id, delivery.id),
    ).rejects.toMatchObject({ statusCode: 404 });
    const input = {
      id: randomUUID(),
      content: "解释这段判断。",
      priority: "immediate" as const,
      selection: {
        artifactId: delivery.id,
        version: delivery.version,
        text: "用户可选的文字",
      },
    };
    expect((await service.acceptMessage(task.id, input)).changed).toBe(true);
    await expect(
      service.acceptMessage(other.id, { ...input, id: randomUUID() }),
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      service.acceptMessage(task.id, {
        ...input,
        id: randomUUID(),
        selection: { ...input.selection, version: 99 },
      }),
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      service.deliver(task.id, run.id, {
        kind: "hypothesis",
        entityId: randomUUID(),
        title: "不存在的判断",
        summary: "摘要",
      }),
    ).rejects.toMatchObject({ statusCode: 404 });
  });

  it("persists schedulable input without changing the status of ongoing computation", async () => {
    const { repo, task, service } = await setup();
    await repo.updateTask(task.id, { status: "completed" });
    await userMessage(service, task.id);
    expect((await repo.getTask(task.id))?.status).toBe("queued");
    await repo.updateTask(task.id, { status: "running" });
    await userMessage(service, task.id);
    expect((await repo.getTask(task.id))?.status).toBe("running");
    await service.startRun(task.id, "reply");
    await repo.updateTask(task.id, { status: "waiting_user" });
    await userMessage(service, task.id);
    expect((await repo.getTask(task.id))?.status).toBe("waiting_user");
  });

  it("requires a real run for interactive delivery while allowing preauthorized evaluation", async () => {
    const { repo, task, service } = await setup();
    await repo.updateTask(task.id, {
      reportMarkdown: "评测报告的软件测试内容。",
    });
    const input = {
      kind: "report" as const,
      title: "研究报告",
      summary: "测试摘要",
    };
    await expect(service.deliver(task.id, null, input)).rejects.toMatchObject({
      code: "DELIVERY_RUN_REQUIRED",
    });
    await repo.setSetting(`evaluation-task:${task.id}`, {
      model: "fixture-only",
    });
    const delivery = await service.deliver(task.id, null, input);
    expect(delivery.runId).toBeNull();
    expect((await service.state(task.id)).runs).toEqual([]);
  });

  it("validates a complete claim before changing any message status", async () => {
    const { repo, task, service } = await setup();
    const message = await userMessage(service, task.id);
    await expect(
      service.startRun(task.id, "reply", [message.id, randomUUID()]),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(
      (
        await repo.listEntities<ConversationMessage>(
          task.id,
          "conversation_messages",
        )
      )[0]?.status,
    ).toBe("received");
    expect(await repo.listEntities<WorkRun>(task.id, "work_runs")).toHaveLength(
      0,
    );
  });
});
