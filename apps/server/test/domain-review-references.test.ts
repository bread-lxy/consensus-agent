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

describe("Codex strict review response schema", () => {
  it("requires every property recursively and uses closed objects", async () => {
    const { repo, task } = await prepareResearch();
    const schema = buildIndependentReviewRequest(
      await repo.getBundle(task.id),
    ).outputSchema;
    let objects = 0;
    function check(value: unknown) {
      if (!value || typeof value !== "object") return;
      if (Array.isArray(value)) return value.forEach(check);
      const node = value as Record<string, unknown>;
      if (node.type === "object" && node.properties) {
        objects++;
        expect(node.additionalProperties).toBe(false);
        expect([...((node.required as string[]) ?? [])].sort()).toEqual(
          Object.keys(node.properties as object).sort(),
        );
      }
      for (const bound of ["exclusiveMinimum", "exclusiveMaximum"]) {
        if (bound in node) expect(typeof node[bound]).toBe("number");
      }
      Object.values(node).forEach(check);
    }
    check(schema);
    expect(objects).toBeGreaterThanOrEqual(6);
    expect(schema).not.toHaveProperty("$schema");
  });

  it("accepts null for absent optional audit fields and preserves required references", async () => {
    const { repo, task, evidence } = await prepareResearch();
    const bundle = await repo.getBundle(task.id);
    const result = parseIndependentReviewOutput(
      {
        ...fixtureReview(bundle),
        claimAudits: [
          {
            outlineClaimId: null,
            statement: "这是一条供软件回归测试使用的报告论断。",
            verdict: "supported",
            reason: "检查引用是否被限制在当前研究的证据编号集合。",
            evidenceLocations: [
              {
                evidenceId: evidence.id,
                quote: QUOTE,
                start: null,
                end: null,
                page: null,
                table: null,
              },
            ],
          },
        ],
      },
      bundle,
    );
    expect(result.claimAudits?.[0]?.outlineClaimId).toBeUndefined();
    expect(result.claimAudits?.[0]?.evidenceLocations[0]).toMatchObject({
      evidenceId: evidence.id,
      quote: QUOTE,
      start: undefined,
      end: undefined,
      page: undefined,
      table: undefined,
    });
    expect(() =>
      parseIndependentReviewOutput(
        {
          ...fixtureReview(bundle),
          criteria: [
            { ...fixtureReview(bundle).criteria[0], evidenceIds: null },
          ],
        },
        bundle,
      ),
    ).toThrow();
  });

  it("accepts historical omitted audits and explicit null without changing scores", async () => {
    const { repo, task } = await prepareResearch();
    const bundle = await repo.getBundle(task.id);
    const historical = fixtureReview(bundle);
    expect(
      parseIndependentReviewOutput(
        { ...historical, claimAudits: null },
        bundle,
      ),
    ).toEqual({
      ...parseIndependentReviewOutput(historical, bundle),
      claimAudits: undefined,
    });
  });
});
