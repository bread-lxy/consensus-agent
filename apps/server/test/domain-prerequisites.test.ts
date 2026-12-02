import { randomUUID } from "node:crypto";
import type { ConversationState, StrategyVersion } from "@consensus/contracts";
import { describe, expect, it } from "vitest";
import { missingCriteriaDisclosure } from "../src/domain/prerequisites.js";
import { ResearchService } from "../src/domain/service.js";
import {
  conversationPrompt,
  researchPrerequisitesPrompt,
  researchPrompt,
} from "../src/prompts.js";
import {
  claimInput,
  consensusInput,
  defaultCriteria,
  MemoryRepository,
  makeEvidence,
  makeTask,
  NOW,
  prepareResearch,
} from "./domain-fixtures.js";

async function unstarted() {
  const repo = new MemoryRepository(),
    task = makeTask(repo),
    service = new ResearchService(repo, { now: () => NOW });
  const evidence = makeEvidence(task.id);
  await repo.saveEntity("evidence", evidence);
  return { repo, task, service, evidence };
}
function hypothesis(evidenceId: string) {
  return {
    consensusId: randomUUID(),
    title: "行业需求待验证判断",
    statement: "下一验证期间的需求可能低于当前公开预期。",
    divergence: "冻结样本看好增长，本判断检查下降的可能。",
    mechanism: "库存调整可能影响终端需求与披露销售的关系。",
    evidenceIds: [evidenceId],
    counterEvidenceIds: [],
    counterEvidenceSearch: "检查公开报告的反向解释，未发现能够确认的反对结论。",
    falsifier: "如果终端需求同比没有下降，则判断不成立。",
    resolutionDate: "2027-06-30",
    prediction: "2027年上半年需求同比下降，按正式披露验证。",
  };
}

describe("task criteria admission", () => {
  it("requires frozen criteria before any new research result, including reports", async () => {
    const { repo, task, service, evidence } = await unstarted();
    for (const write of [
      () => service.addClaim(task.id, claimInput(evidence.id)),
      () => service.freezeConsensus(task.id, consensusInput([randomUUID()])),
      () => service.addHypothesis(task.id, hypothesis(evidence.id)),
      () =>
        service.saveReport(
          task.id,
          `这是说明研究局限的完整测试报告，引用原始公开资料以便核查。[evidence:${evidence.id}]`,
        ),
    ])
      await expect(write()).rejects.toMatchObject({
        code: "TASK_CRITERIA_NOT_FROZEN",
      });
    expect((await repo.getBundle(task.id)).claims).toHaveLength(0);
    await expect(
      service.saveReport(
        task.id,
        "这是一份只有来源尚未形成既有研究结果的测试报告，不能借用历史恢复模式。这里使用完整报告长度以便直接验证前置规则。",
        { recoveryMode: "missing_criteria" },
      ),
    ).rejects.toMatchObject({ code: "REPORT_RECOVERY_NOT_ALLOWED" });
    await service.freezeCriteria(task.id, { criteria: defaultCriteria });
    await expect(
      service.addClaim(task.id, claimInput(evidence.id)),
    ).resolves.toMatchObject({ taskId: task.id });
  });

  it.each(["multiple", "invalid"])(
    "rejects %s frozen criteria records instead of treating them as valid",
    async (kind) => {
      const { repo, task, service, evidence } = await prepareResearch();
      const record = (await repo.getBundle(task.id)).criteria[0]!;
      await repo.saveEntity(
        "criteria",
        kind === "multiple"
          ? { ...record, id: randomUUID() }
          : { ...record, frozenAt: "not-a-time" },
      );
      await expect(
        service.addClaim(task.id, {
          ...claimInput(evidence.id),
          actor: "另一个主体",
        }),
      ).rejects.toMatchObject({ code: "INVALID_TASK_CRITERIA" });
    },
  );

  it("recovers only an explicit legacy diagnostic report and preserves the original evidence", async () => {
    const { repo, task, service, evidence, claim } = await prepareResearch();
    // Model historical persisted data, not a path that production may create.
    repo.entities.get("criteria")?.clear();
    await repo.updateTask(task.id, { reportMarkdown: "" });
    const before = await repo.getBundle(task.id);
    const markdown = `已有公开样本支持需求增长，但缺少预先冻结的核查标准，本文仅整理已有观点及其限制。[evidence:${evidence.id}]`;
    await expect(service.saveReport(task.id, markdown)).rejects.toMatchObject({
      code: "TASK_CRITERIA_NOT_FROZEN",
    });
    await expect(
      service.freezeCriteria(task.id, { criteria: defaultCriteria }),
    ).rejects.toMatchObject({ code: "LATE_CRITERIA_FREEZE" });
    await expect(
      service.addClaim(task.id, {
        ...claimInput(evidence.id),
        actor: "新增主体",
      }),
    ).rejects.toMatchObject({ code: "TASK_CRITERIA_NOT_FROZEN" });
    const saved = await service.saveReport(task.id, markdown, {
      recoveryMode: "missing_criteria",
    });
    expect(saved.reportMarkdown).toContain(missingCriteriaDisclosure("zh"));
    expect((await repo.getBundle(task.id)).criteria).toEqual([]);
    expect((await repo.getBundle(task.id)).evidence).toEqual(before.evidence);
    expect((await repo.getBundle(task.id)).claims).toEqual([claim]);
    expect(repo.events).toContainEqual(
      expect.objectContaining({
        type: "report.recovery",
        data: expect.objectContaining({
          mode: "missing_criteria",
          code: "TASK_CRITERIA_NOT_FROZEN",
          revision: saved.revision,
        }),
      }),
    );
    const repeated = await service.saveReport(task.id, saved.reportMarkdown, {
      recoveryMode: "missing_criteria",
    });
    expect(repeated.revision).toBe(saved.revision);
    await expect(
      service.saveReport(
        task.id,
        `测试恢复报告仍然不能引用并不存在的来源，未知引用应该被拒绝。[evidence:${randomUUID()}]`,
        { recoveryMode: "missing_criteria" },
      ),
    ).rejects.toMatchObject({ code: "INVALID_REPORT_CITATIONS" });
  });

  it("does not let a standard task opt into missing-criteria recovery", async () => {
    const { service, task } = await prepareResearch();
    await expect(
      service.saveReport(
        task.id,
        "这是已有标准的任务，不能使用历史缺少标准恢复模式来更改评估要求。这里使用完整报告长度以便直接验证前置规则。",
        { recoveryMode: "missing_criteria" },
      ),
    ).rejects.toMatchObject({ code: "REPORT_RECOVERY_NOT_ALLOWED" });
  });

  it("gives reply turns and autonomous research the same prerequisite or recovery instructions", async () => {
    const { repo, task } = await unstarted();
    const state: ConversationState = {
      mode: "interactive",
      stage: "research",
      messages: [],
      runs: [],
      questions: [],
      plans: [],
      deliveries: [],
      activeRunId: null,
      pendingQuestionId: null,
      latestPlanId: null,
    };
    const strategy = { instructions: "核查真实来源" } as StrategyVersion;
    const fresh = await repo.getBundle(task.id);
    for (const text of [
      conversationPrompt(fresh, state, "reply", []),
      researchPrompt(fresh, strategy),
    ])
      expect(text).toContain(researchPrerequisitesPrompt(fresh));
    await repo.updateTask(task.id, {
      reportMarkdown: "此前形成的历史研究结果",
    });
    const legacy = await repo.getBundle(task.id);
    for (const text of [
      conversationPrompt(legacy, state, "reply", []),
      researchPrompt(legacy, strategy),
    ]) {
      expect(text).toContain("LEGACY REPORT RECOVERY MODE");
      expect(text).toContain("recoveryMode: missing_criteria");
      expect(text.indexOf("report_outline_save")).toBeLessThan(
        text.indexOf("report_save"),
      );
      expect(text).toContain("evidenceLocations");
      expect(text).toContain("Do not call criteria_freeze retrospectively");
    }
  });
});
