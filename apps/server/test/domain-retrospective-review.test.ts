import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildIndependentReviewRequest } from "../src/domain/review.js";
import {
  defaultCriteria,
  fixtureReview,
  prepareResearch,
  reviewer,
} from "./domain-fixtures.js";

async function legacyFixture() {
  const fixture = await prepareResearch();
  // Simulate an immutable historical task created before the write prerequisite existed.
  fixture.repo.entities.get("criteria")!.clear();
  return fixture;
}
describe("retrospective independent diagnosis", () => {
  it("requires an explicit trusted diagnostic mode and never backfills task criteria", async () => {
    const { repo, task, service } = await legacyFixture();
    await expect(
      service.prepareIndependentReview(task.id),
    ).rejects.toMatchObject({ code: "TASK_CRITERIA_NOT_FROZEN" });
    const request = await service.prepareIndependentReview(task.id, {
      mode: "retrospective",
    });
    expect(request.mode).toBe("retrospective");
    expect(request.prompt).toContain("回顾性独立诊断");
    expect(request.prompt).toContain('"frozenCriteria":null');
    expect(request.prompt).toContain("criteria 必须输出空数组");
    expect(request.outputSchema).toMatchObject({
      properties: { criteria: { minItems: 0, maxItems: 0 } },
    });
    expect(JSON.stringify(request.outputSchema)).not.toContain('"not":');
    await expect(
      service.freezeCriteria(task.id, { criteria: defaultCriteria }),
    ).rejects.toMatchObject({ code: "LATE_CRITERIA_FREEZE" });
    expect((await repo.getBundle(task.id)).criteria).toEqual([]);
  });
  it("persists all six evidence scores but enforces the missing-standard error and a failed overall result", async () => {
    const { repo, task, service } = await legacyFixture();
    const programmatic = await service.assess(task.id);
    const request = await service.prepareIndependentReview(task.id, {
      mode: "retrospective",
    });
    const output = fixtureReview(await repo.getBundle(task.id));
    const diagnosis = await service.saveIndependentReview(
      task.id,
      request,
      output,
      reviewer(),
    );
    expect(diagnosis).toMatchObject({
      kind: "independent",
      passed: false,
      criteria: [],
      provenance: { mode: "retrospective", isolated: true },
    });
    expect(diagnosis.dimensions.map((d) => d.score)).toEqual([
      4, 4, 4, 4, 4, 4,
    ]);
    expect(diagnosis.findings).toContainEqual(
      expect.objectContaining({
        code: "TASK_CRITERIA_NOT_FROZEN",
        severity: "error",
      }),
    );
    const bundle = await repo.getBundle(task.id);
    expect(bundle.criteria).toEqual([]);
    expect(bundle.assessments.find((a) => a.id === programmatic.id)).toEqual(
      programmatic,
    );
    expect(bundle.assessments.find((a) => a.id === diagnosis.id)).toEqual(
      diagnosis,
    );
  });
  it("does not admit invented criteria, unknown evidence, invalid quotations or self-review in diagnostic mode", async () => {
    const { repo, task, service, evidence } = await legacyFixture();
    const request = await service.prepareIndependentReview(task.id, {
      mode: "retrospective",
    });
    const output = fixtureReview(await repo.getBundle(task.id));
    await expect(
      service.saveIndependentReview(
        task.id,
        request,
        {
          ...output,
          criteria: [
            {
              id: "invented",
              result: "met",
              reason: "This is not an approved task criterion.",
              evidenceIds: [evidence.id],
            },
          ],
        },
        reviewer(),
      ),
    ).rejects.toMatchObject({ code: "REVIEW_CRITERIA_MISMATCH" });
    await expect(
      service.saveIndependentReview(
        task.id,
        request,
        {
          ...output,
          findings: [
            {
              code: "UNKNOWN_SOURCE",
              severity: "error",
              message: "The cited source does not belong to this task.",
              evidenceIds: [randomUUID()],
            },
          ],
        },
        reviewer(),
      ),
    ).rejects.toMatchObject({ code: "REVIEW_UNKNOWN_EVIDENCE" });
    const statement = (await repo.getTask(task.id))!.reportMarkdown.split(
      "[evidence:",
    )[0]!;
    await expect(
      service.saveIndependentReview(
        task.id,
        request,
        {
          ...output,
          claimAudits: [
            {
              statement,
              verdict: "supported",
              reason: "The evidence must contain the exact cited words.",
              evidenceLocations: [
                {
                  evidenceId: evidence.id,
                  quote:
                    "This quotation was invented and does not exist in the source.",
                },
              ],
            },
          ],
        },
        reviewer(),
      ),
    ).rejects.toThrow();
    await expect(
      service.saveIndependentReview(task.id, request, output, {
        ...reviewer(),
        threadId: task.threadId,
      }),
    ).rejects.toMatchObject({ code: "REVIEW_CONTEXT_NOT_ISOLATED" });
    await expect(
      service.saveIndependentReview(
        task.id,
        { ...request, mode: "standard" },
        output,
        reviewer(),
      ),
    ).rejects.toMatchObject({ code: "INVALID_REVIEW_MODE" });
  });
  it("cannot replace valid frozen criteria with retrospective diagnosis", async () => {
    const { repo, task, service } = await prepareResearch();
    await expect(
      service.prepareIndependentReview(task.id, { mode: "retrospective" }),
    ).rejects.toMatchObject({ code: "TASK_CRITERIA_NOT_FROZEN" });
    const bundle = await repo.getBundle(task.id);
    const duplicate = {
      ...bundle,
      criteria: [
        bundle.criteria[0]!,
        { ...bundle.criteria[0]!, id: randomUUID() },
      ],
    };
    expect(() =>
      buildIndependentReviewRequest(duplicate, { mode: "retrospective" }),
    ).toThrow();
    expect(() => buildIndependentReviewRequest(duplicate)).toThrow();
  });
});
