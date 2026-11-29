import type { Claim } from "@consensus/contracts";
import { describe, expect, it } from "vitest";
import {
  programmaticAssessment,
  ResearchService,
  RUBRIC_VERSION,
} from "../src/domain/index.js";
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

function required<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("Missing software-test fixture");
  return value;
}
async function setup() {
  const repo = new MemoryRepository();
  const task = makeTask(repo);
  const service = new ResearchService(repo, { now: () => NOW });
  await service.freezeCriteria(task.id, { criteria: defaultCriteria });
  const view = async (
    subject: string,
    stance: Claim["stance"],
    actor = "Research House",
  ) => {
    const quote = `软件测试原文：${actor} 对命题“${subject}”登记的立场为 ${stance}，仅用于程序检查。`;
    const evidence = makeEvidence(task.id, { content: quote });
    await repo.saveEntity("evidence", evidence);
    return service.addClaim(task.id, {
      ...claimInput(evidence.id, actor),
      subject,
      stance,
      quote,
      statement: `软件测试观点：${actor} 对“${subject}”记录 ${stance} 立场。`,
    });
  };
  const report = async () => {
    const bundle = await repo.getBundle(task.id);
    await service.saveReport(
      task.id,
      "这是分命题计数的软件测试报告。每个命题独立保留观点和证据，样本局限需要如实说明。" +
        bundle.evidence.map((source) => `[evidence:${source.id}]`).join(" "),
    );
  };
  return { repo, task, service, view, report };
}
const globalGrowth = "2027年全球需求增长";
const chinaGrowth = "2027年中国需求增长";

describe("proposition-specific consensus", () => {
  it("preserves one actor's opposite views on different propositions and cannot rewrite the frozen result", async () => {
    const { repo, task, service, view, report } = await setup();
    const worldwide = await view(globalGrowth, "supports");
    const china = await view(chinaGrowth, "opposes");
    const input = consensusInput([worldwide.id, china.id]);
    const snapshot = await service.freezeConsensus(task.id, input);
    expect(snapshot.positions).toHaveLength(2);
    expect(
      snapshot.positions.find((position) => position.subject === globalGrowth),
    ).toMatchObject({
      stance: "supports",
      actors: ["Research House"],
      claimIds: [worldwide.id],
    });
    expect(
      snapshot.positions.find((position) => position.subject === chinaGrowth),
    ).toMatchObject({
      stance: "opposes",
      actors: ["Research House"],
      claimIds: [china.id],
    });
    await report();
    const assessment = await service.assess(task.id);
    expect(assessment.passed).toBe(true);
    expect(
      assessment.findings.some(
        (finding) => finding.code === "DUPLICATE_CONSENSUS_ACTOR",
      ),
    ).toBe(false);
    await expect(
      service.freezeConsensus(task.id, {
        ...input,
        summary: "试图改写已经冻结的观点统计。",
      }),
    ).rejects.toMatchObject({ code: "CONSENSUS_ALREADY_FROZEN" });
    expect((await repo.getBundle(task.id)).consensus).toEqual([snapshot]);
  });

  it("still marks conflicting stances by one actor within one proposition as uncertain", async () => {
    const { task, service, view, report } = await setup();
    const one = await view(globalGrowth, "supports");
    const two = await view(globalGrowth, "opposes", "  research   house  ");
    const snapshot = await service.freezeConsensus(
      task.id,
      consensusInput([one.id, two.id]),
    );
    expect(snapshot.positions).toEqual([
      expect.objectContaining({
        subject: globalGrowth,
        stance: "uncertain",
        actors: ["Research House"],
        claimIds: [one.id, two.id],
      }),
    ]);
    await report();
    expect((await service.assess(task.id)).passed).toBe(true);
  });

  it("normalizes subject Unicode and spacing before grouping", async () => {
    const { task, service, view } = await setup();
    const one = await view(
      "　Ｇｌｏｂａｌ　Ｄｅｍａｎｄ　２０２７　",
      "supports",
    );
    const two = await view("Global   Demand 2027", "supports");
    const snapshot = await service.freezeConsensus(
      task.id,
      consensusInput([one.id, two.id]),
    );
    expect(snapshot.positions).toHaveLength(1);
    expect(snapshot.positions[0]).toMatchObject({
      subject: "Global Demand 2027",
      actors: ["Research House"],
      claimIds: [one.id, two.id],
    });
  });

  it("deduplicates declared actor aliases independently within each proposition", async () => {
    const { repo, task, service, view, report } = await setup();
    const claims = [
      await view(globalGrowth, "supports", "Research House"),
      await view(globalGrowth, "supports", "Research Holdings"),
      await view(chinaGrowth, "opposes", "Research House"),
      await view(chinaGrowth, "opposes", "Research Holdings"),
    ];
    const proof = makeEvidence(task.id, {
      content: "软件测试身份记录：Research House 为 Research Holdings 的简称。",
    });
    await repo.saveEntity("evidence", proof);
    const snapshot = await service.freezeConsensus(task.id, {
      ...consensusInput(claims.map((claim) => claim.id)),
      actorAliases: [
        {
          canonicalActor: "Research Holdings",
          aliases: ["Research House"],
          evidenceIds: [proof.id],
        },
      ],
    });
    expect(snapshot.positions).toHaveLength(2);
    for (const position of snapshot.positions) {
      expect(position.actors).toEqual(["Research Holdings"]);
      expect(position.claimIds).toHaveLength(2);
    }
    expect(
      repo.events.find((event) => event.type === "consensus.frozen")?.data,
    ).toMatchObject({
      actorCount: 1,
      subjectCount: 2,
      subjectActorCounts: [
        { subject: globalGrowth, actorCount: 1 },
        { subject: chinaGrowth, actorCount: 1 },
      ],
    });
    await report();
    expect((await service.assess(task.id)).passed).toBe(true);
  });

  it("detects repeated actors within the same proposition", async () => {
    const { repo, task, service, view, report } = await setup();
    const one = await view(globalGrowth, "supports");
    const two = await view(globalGrowth, "supports", " research house ");
    const snapshot = await service.freezeConsensus(
      task.id,
      consensusInput([one.id, two.id]),
    );
    const position = required(snapshot.positions[0]);
    await repo.saveEntity("consensus", {
      ...snapshot,
      positions: [
        { ...position, claimIds: [one.id] },
        { ...position, claimIds: [two.id] },
      ],
    });
    await report();
    const assessment = await service.assess(task.id);
    expect(assessment.passed).toBe(false);
    expect(assessment.findings).toContainEqual(
      expect.objectContaining({
        code: "DUPLICATE_CONSENSUS_ACTOR",
        severity: "error",
        message: expect.stringContaining(globalGrowth),
      }),
    );
  });

  it("rejects a declared proposition that differs from its member claims", async () => {
    const { repo, task, service, view, report } = await setup();
    const one = await view(globalGrowth, "supports");
    const snapshot = await service.freezeConsensus(
      task.id,
      consensusInput([one.id]),
    );
    await repo.saveEntity("consensus", {
      ...snapshot,
      positions: snapshot.positions.map((position) => ({
        ...position,
        subject: chinaGrowth,
      })),
    });
    await report();
    const assessment = await service.assess(task.id);
    expect(assessment.findings).toContainEqual(
      expect.objectContaining({
        code: "POSITION_SUBJECT_MISMATCH",
        severity: "error",
        evidenceIds: one.evidenceIds,
        message: expect.stringContaining(one.id),
      }),
    );
    expect(assessment.passed).toBe(false);
  });

  it("flags mixed legacy counts without rewriting the snapshot or a saved v1 assessment", async () => {
    const { repo, task, service, view, report } = await setup();
    const one = await view(globalGrowth, "supports");
    const two = await view(chinaGrowth, "opposes");
    const snapshot = await service.freezeConsensus(
      task.id,
      consensusInput([one.id, two.id]),
    );
    await report();
    // A historical software fixture, deliberately preserving the former global-actor grouping.
    const legacy = {
      ...snapshot,
      positions: [
        {
          label: "旧版同一主体跨命题被合并",
          stance: "uncertain" as const,
          actors: ["Research House"],
          claimIds: [one.id, two.id],
        },
      ],
    };
    const old = {
      ...programmaticAssessment(await repo.getBundle(task.id), NOW),
      rubricVersion: "research-integrity-v1",
    };
    await repo.saveEntity("assessments", old);
    await repo.saveEntity("consensus", legacy);
    const current = await service.assess(task.id);
    expect(current.rubricVersion).toBe("research-integrity-v2");
    expect(current.rubricVersion).toBe(RUBRIC_VERSION);
    expect(current.passed).toBe(false);
    expect(
      current.dimensions.find(
        (dimension) => dimension.key === "consensus_quality",
      )?.score,
    ).toBe(2);
    expect(current.findings).toContainEqual(
      expect.objectContaining({
        code: "LEGACY_MIXED_PROPOSITION_COUNTS",
        severity: "warning",
        message: expect.stringContaining(snapshot.id),
      }),
    );
    expect(
      current.findings.some((finding) => finding.code === "SAMPLE_SCOPE_ONLY"),
    ).toBe(false);
    const after = await repo.getBundle(task.id);
    expect(after.consensus).toEqual([legacy]);
    expect(
      after.assessments.find((assessment) => assessment.id === old.id),
    ).toEqual(old);
  });

  it("does not infer grouped denominators from homogeneous positions in a mixed legacy snapshot", async () => {
    const { repo, task, service, view, report } = await setup();
    const one = await view(globalGrowth, "supports");
    const two = await view(chinaGrowth, "opposes");
    const snapshot = await service.freezeConsensus(
      task.id,
      consensusInput([one.id, two.id]),
    );
    const legacy = {
      ...snapshot,
      positions: snapshot.positions.map((position) => ({
        label: position.label,
        stance: position.stance,
        actors: position.actors,
        claimIds: position.claimIds,
      })),
    };
    await repo.saveEntity("consensus", legacy);
    await report();
    const assessment = await service.assess(task.id);
    expect(
      assessment.findings.some(
        (finding) => finding.code === "LEGACY_MIXED_PROPOSITION_COUNTS",
      ),
    ).toBe(true);
    expect(
      assessment.findings.some(
        (finding) => finding.code === "SAMPLE_SCOPE_ONLY",
      ),
    ).toBe(false);
    expect((await repo.getBundle(task.id)).consensus).toEqual([legacy]);
  });

  it("can inspect a single-proposition legacy record while disclosing its missing subject field", async () => {
    const { repo, task, service, consensus } = await prepareResearch();
    const legacy = {
      ...consensus,
      positions: consensus.positions.map((position) => ({
        label: position.label,
        stance: position.stance,
        actors: position.actors,
        claimIds: position.claimIds,
      })),
    };
    await repo.saveEntity("consensus", legacy);
    const assessment = await service.assess(task.id);
    expect(assessment.passed).toBe(true);
    expect(assessment.findings).toContainEqual(
      expect.objectContaining({
        code: "LEGACY_SINGLE_PROPOSITION",
        severity: "info",
      }),
    );
    expect((await repo.getBundle(task.id)).consensus).toEqual([legacy]);
  });
});

