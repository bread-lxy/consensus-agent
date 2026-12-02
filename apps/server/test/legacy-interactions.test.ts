import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { AskUserInput, PlanContent } from "@consensus/contracts";
import { describe, expect, it } from "vitest";
import { ConversationService } from "../src/conversation.js";
import { MemoryRepository, makeTask, NOW } from "./domain-fixtures.js";

// Captured from the retired generators, not a replacement production generator.
const fixture = JSON.parse(
  readFileSync(
    new URL("./fixtures/legacy-interactions.json", import.meta.url),
    "utf8",
  ),
);
const questions = AskUserInput.parse(fixture.questions);
const plan = PlanContent.parse(fixture.plan);
async function setup() {
  const repo = new MemoryRepository();
  const task = await makeTask(repo, {
    question: "legacy-fixture-topic",
    interactionMode: "interactive",
    status: "queued",
    threadId: "old-thread",
  });
  const service = new ConversationService(repo, { now: () => NOW });
  return { repo, task, service };
}

describe("legacy preparation upgrade", () => {
  it("retires only the old pending card once and retains its checkpoint and history", async () => {
    const { repo, task, service } = await setup();
    const run = await service.startRun(task.id, "clarification");
    const card = await service.ask(task.id, run.id, questions);
    await service.finishRun(task.id, run.id, { status: "waiting_user" });
    await repo.setSetting("runtime-checkpoint:old-thread", {
      history: ["original"],
    });
    await repo.setSetting(`conversation-execution:${task.id}`, {
      phase: "review",
      correction: 2,
    });
    const other = new ConversationService(repo);
    expect(
      await Promise.all([
        service.refreshLegacyPreparation(task.id),
        other.refreshLegacyPreparation(task.id),
      ]),
    ).toEqual([true, false]);
    expect(await service.state(task.id)).toMatchObject({
      stage: "clarification",
      pendingQuestionId: null,
      questions: [{ ...card, status: "superseded" }],
      runs: [{ id: run.id, status: "waiting_user" }],
    });
    expect(await repo.getTask(task.id)).toMatchObject({
      status: "queued",
      threadId: null,
      turnId: null,
    });
    expect(await repo.getSetting("runtime-checkpoint:old-thread")).toEqual({
      history: ["original"],
    });
    expect(await repo.getSetting(`conversation-execution:${task.id}`)).toEqual({
      phase: "research",
      correction: 0,
    });
  });

  it("recognizes old conversations saved before interactionMode existed", async () => {
    const { repo, task, service } = await setup();
    const run = await service.startRun(task.id, "clarification");
    await service.ask(task.id, run.id, questions);
    await service.finishRun(task.id, run.id, { status: "waiting_user" });
    await repo.updateTask(task.id, { interactionMode: undefined });
    expect(await service.refreshLegacyPreparation(task.id)).toBe(true);
    expect((await service.state(task.id)).pendingQuestionId).toBeNull();
  });

  it("preserves submitted answers and every user-edited plan version", async () => {
    const { repo, task, service } = await setup();
    const clarify = await service.startRun(task.id, "clarification");
    const card = await service.ask(task.id, clarify.id, questions);
    await service.finishRun(task.id, clarify.id, { status: "waiting_user" });
    const answers = Object.fromEntries(
      questions.questions.map((q) => [q.id, `用户的要求：${q.id}`]),
    );
    await service.answer(task.id, card.id, {
      submissionId: randomUUID(),
      answers,
    });
    const planning = await service.startRun(task.id, "planning");
    const draft = await service.proposePlan(task.id, planning.id, plan);
    await service.finishRun(task.id, planning.id, { status: "waiting_user" });
    const edited = await service.editPlan(task.id, draft.id, {
      version: draft.version,
      content: { ...plan, scope: "只使用2025年至今的中国公开披露" },
    });
    const before = await service.state(task.id);
    expect(await service.refreshLegacyPreparation(task.id)).toBe(true);
    const after = await service.state(task.id);
    expect(after.stage).toBe("planning");
    expect(after.questions).toEqual(before.questions);
    expect(after.plans).toEqual(
      before.plans.map((item) =>
        item.id === edited.id ? { ...item, status: "superseded" } : item,
      ),
    );
    expect(after.messages).toEqual(before.messages);
    expect((await repo.getTask(task.id))?.revision).toBe(task.revision);
  });

  it.each(["completed", "cancelled"] as const)(
    "leaves %s tasks untouched",
    async (status) => {
      const { repo, task, service } = await setup();
      const run = await service.startRun(task.id, "planning");
      await service.proposePlan(task.id, run.id, plan);
      await service.finishRun(task.id, run.id, { status: "waiting_user" });
      await repo.updateTask(task.id, { status });
      const before = await service.state(task.id);
      expect(await service.refreshLegacyPreparation(task.id)).toBe(false);
      expect(await service.state(task.id)).toEqual(before);
    },
  );

  it("leaves approved plans and similar but non-template questions untouched", async () => {
    const { task, service } = await setup();
    const run = await service.startRun(task.id, "clarification");
    const changed = structuredClone(questions);
    const firstOption = changed.questions[0]?.options[0];
    if (!firstOption) throw new Error("Missing legacy fixture option");
    firstOption.description = "主题相关的具体内容";
    const card = await service.ask(task.id, run.id, changed);
    await service.finishRun(task.id, run.id, { status: "waiting_user" });
    expect(await service.refreshLegacyPreparation(task.id)).toBe(false);
    await service.answer(task.id, card.id, {
      submissionId: randomUUID(),
      answers: Object.fromEntries(
        changed.questions.map((q) => [q.id, q.options[0]?.label ?? "用户回答"]),
      ),
    });
    const planning = await service.startRun(task.id, "planning");
    const draft = await service.proposePlan(task.id, planning.id, plan);
    await service.finishRun(task.id, planning.id, { status: "waiting_user" });
    await service.approvePlan(task.id, draft.id, draft.version);
    expect(await service.refreshLegacyPreparation(task.id)).toBe(false);
  });

  it("does not overwrite a concurrent active run", async () => {
    const { task, service } = await setup();
    const run = await service.startRun(task.id, "clarification");
    await service.ask(task.id, run.id, questions);
    expect(await service.refreshLegacyPreparation(task.id)).toBe(false);
  });
});
