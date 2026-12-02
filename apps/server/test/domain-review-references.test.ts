import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  buildIndependentReviewRequest,
  parseIndependentReviewOutput,
} from "../src/domain/index.js";
import { fixtureReview, prepareResearch, QUOTE } from "./domain-fixtures.js";

describe("task-scoped independent review references", () => {
  it("supplies exact evidence IDs in every citation field and frozen criterion IDs", async () => {
    const { repo, task, evidence } = await prepareResearch();
    const bundle = await repo.getBundle(task.id);
    const request = buildIndependentReviewRequest(bundle);
    expect(request.outputSchema).toMatchObject({
      properties: {
        findings: {
          items: {
            properties: {
              evidenceIds: { items: { enum: [evidence.id] } },
            },
          },
        },
        criteria: {
          items: {
            properties: {
              id: {
                enum: bundle.criteria.flatMap((item) =>
                  item.criteria.map((c) => c.id),
                ),
              },
              evidenceIds: { items: { enum: [evidence.id] } },
            },
          },
        },
        claimAudits: {
          items: {
            properties: {
              evidenceLocations: {
                items: {
                  properties: {
                    evidenceId: { enum: [evidence.id] },
                  },
                },
              },
            },
          },
        },
      },
    });
    expect(request.prompt).toContain("不能使用主张、共识、假设或报告的编号");
  });

  it("reports the invalid reference without changing the submitted review", async () => {
    const { repo, task } = await prepareResearch();
    const bundle = await repo.getBundle(task.id);
    const output = fixtureReview(bundle);
    const unknown = randomUUID();
    output.criteria[0]!.evidenceIds = [unknown];
    const original = structuredClone(output);
    let failure: unknown;
    try {
      parseIndependentReviewOutput(output, bundle);
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      code: "REVIEW_UNKNOWN_EVIDENCE",
      details: { unknownEvidenceIds: [unknown] },
    });
    expect(output).toEqual(original);
  });

  it("validates evidence IDs in individual claim audits as well as findings and criteria", async () => {
    const { repo, task } = await prepareResearch();
    const bundle = await repo.getBundle(task.id);
    expect(() =>
      parseIndependentReviewOutput(
        {
          ...fixtureReview(bundle),
          claimAudits: [
            {
              statement: "这是一条供软件回归测试使用的报告论断。",
              verdict: "supported",
              reason: "检查引用是否被限制在当前研究的证据编号集合。",
              evidenceLocations: [{ evidenceId: randomUUID(), quote: QUOTE }],
            },
          ],
        },
        bundle,
      ),
    ).toThrowError(/不存在的证据/);
  });
});
