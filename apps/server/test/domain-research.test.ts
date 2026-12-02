import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ResearchNotebook,
  sourceFamilyIds,
  validateEvidenceLocations,
} from "../src/domain/research.js";
import { ResearchService } from "../src/domain/service.js";
import {
  claimInput,
  consensusInput,
  defaultCriteria,
  fixtureReview,
  MemoryRepository,
  makeEvidence,
  makeTask,
  NOW,
  QUOTE,
  reviewer,
} from "./domain-fixtures.js";

const plan = {
  objective: "核查行业需求与公开观点",
  propositions: ["2026年全球行业需求增长"],
  actorTypes: ["生产企业", "行业机构"],
  regions: ["全球"],
  period: "2026年",
  sourceTypes: ["原始披露", "统计报告"],
  inclusionRules: ["截止时间以前的公开资料"],
  exclusionRules: ["无法确定出处的转载"],
};
const proposition = {
  label: "2026年全球行业需求增长",
  scope: {
    entity: "行业",
    metric: "需求",
    geography: "全球",
    period: "2026年",
    direction: "增长",
  },
};
function setup() {
  const repo = new MemoryRepository(),
    task = makeTask(repo);
  return {
    repo,
    task,
    notebook: new ResearchNotebook(repo, { now: () => NOW }),
    service: new ResearchService(repo, { now: () => NOW }),
  };
}
async function frozen() {
  const context = setup(),
    { repo, task, notebook, service } = context;
  await notebook.saveSamplingPlan(task.id, plan);
  await service.freezeCriteria(task.id, { criteria: defaultCriteria });
  const prop = await notebook.saveProposition(task.id, proposition);
  const evidence = makeEvidence(task.id);
  await repo.saveEntity("evidence", evidence);
  const claim = await service.addClaim(task.id, {
    ...claimInput(evidence.id),
    propositionId: prop.id,
  });
  const consensus = await service.freezeConsensus(
    task.id,
    consensusInput([claim.id]),
  );
  return { ...context, evidence, prop, claim, consensus };
}
const search = {
  provider: "tavily",
  query: "行业需求下降反证",
  purpose: "counter_evidence",
  status: "succeeded",
  results: [],
};

describe("research sampling and proposition identity", () => {
  it("requires preregistration and refuses retrospectively invented sampling plans", async () => {
    const { repo, task, notebook } = setup();
    await expect(notebook.assertSearchAllowed(task.id)).rejects.toMatchObject({
      code: "SAMPLING_PLAN_REQUIRED",
    });
    await repo.saveEntity("evidence", makeEvidence(task.id));
    await expect(
      notebook.saveSamplingPlan(task.id, plan),
    ).rejects.toMatchObject({ code: "LATE_SAMPLING_PLAN" });
  });
  it("preserves plan versions and requires a change explanation", async () => {
    const { task, notebook } = setup();
    const first = await notebook.saveSamplingPlan(task.id, plan);
    await expect(
      notebook.saveSamplingPlan(task.id, plan),
    ).rejects.toMatchObject({ code: "SAMPLING_CHANGE_REASON_REQUIRED" });
    const second = await notebook.saveSamplingPlan(task.id, {
      ...plan,
      changeReason: "新增需求地区覆盖范围",
      regions: ["全球", "中国"],
    });
    expect(first.version).toBe(1);
    expect(second.version).toBe(2);
    expect((await notebook.state(task.id)).samplingPlans[0]).toEqual(first);
  });
  it("unifies synonymous labels only through the same explicit scope and rejects scope overwrite", async () => {
    const { task, notebook } = setup();
    await notebook.saveSamplingPlan(task.id, plan);
    const first = await notebook.saveProposition(task.id, proposition);
    const alias = await notebook.saveProposition(task.id, {
      ...proposition,
      label: "全球行业本年度需求提高",
    });
    expect(alias.id).toBe(first.id);
    await expect(
      notebook.saveProposition(task.id, {
        ...proposition,
        id: first.id,
        scope: { ...proposition.scope, period: "2025年" },
      }),
    ).rejects.toMatchObject({ code: "PROPOSITION_SCOPE_CHANGED" });
    await expect(
      notebook.saveProposition(task.id, {
        ...proposition,
        scope: { ...proposition.scope, period: "2025年" },
      }),
    ).rejects.toMatchObject({ code: "AMBIGUOUS_PROPOSITION_LABEL" });
  });
  it("requires explicit proposition linkage for v2 claims and stores canonical wording", async () => {
    const { repo, task, notebook, service } = setup();
    await service.freezeCriteria(task.id, { criteria: defaultCriteria });
    await notebook.saveSamplingPlan(task.id, plan);
    const prop = await notebook.saveProposition(task.id, proposition),
      evidence = makeEvidence(task.id);
    await repo.saveEntity("evidence", evidence);
    await expect(
      service.addClaim(task.id, claimInput(evidence.id)),
    ).rejects.toMatchObject({ code: "PROPOSITION_REQUIRED" });
    const claim = await service.addClaim(task.id, {
      ...claimInput(evidence.id),
      propositionId: prop.id,
      subject: "不同表达",
    });
    expect(claim.subject).toBe(prop.label);
    expect(claim.evidenceLocations).toEqual([
      { evidenceId: evidence.id, quote: QUOTE },
    ]);
  });
  it("rejects directed searches before freeze and sampling rewrites after freeze", async () => {
    const { task, notebook } = setup();
    await notebook.saveSamplingPlan(task.id, plan);
    await expect(notebook.recordSearch(task.id, search)).rejects.toMatchObject({
      code: "CONSENSUS_REQUIRED_FOR_DIRECTED_SEARCH",
    });
    const ctx = await frozen();
    await expect(
      ctx.notebook.recordSearch(ctx.task.id, {
        ...search,
        purpose: "sampling",
      }),
    ).rejects.toMatchObject({ code: "SAMPLING_ALREADY_FROZEN" });
    await expect(
      ctx.notebook.saveSamplingPlan(ctx.task.id, {
        ...plan,
        changeReason: "修改已冻结研究范围",
      }),
    ).rejects.toMatchObject({ code: "SAMPLING_ALREADY_FROZEN" });
  });
});

describe("source relationships and coverage", () => {
  it("requires actual provenance quotes, rejects cycles, and counts reprints once", async () => {
    const { repo, task, notebook } = setup();
    await notebook.saveSamplingPlan(task.id, plan);
    const original = makeEvidence(task.id),
      reprint = makeEvidence(task.id),
      quote = makeEvidence(task.id);
    for (const e of [original, reprint, quote])
      await repo.saveEntity("evidence", e);
    const relation = {
      evidenceId: reprint.id,
      originalEvidenceId: original.id,
      relationship: "reprint",
      proofQuote: QUOTE,
      basis: "转载原始机构的声明，身份关系仍需语义复核",
    };
    await expect(
      notebook.linkSource(task.id, {
        ...relation,
        proofQuote: "不存在于原文中的转载声明",
      }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_SOURCE_LINK" });
    await notebook.linkSource(task.id, relation);
    await notebook.linkSource(task.id, {
      ...relation,
      evidenceId: quote.id,
      relationship: "quotes",
    });
    await expect(
      notebook.linkSource(task.id, {
        ...relation,
        evidenceId: original.id,
        originalEvidenceId: reprint.id,
      }),
    ).rejects.toMatchObject({ code: "SOURCE_LINK_CYCLE" });
    const links = (await notebook.state(task.id)).sourceLinks;
    expect(sourceFamilyIds([reprint.id, original.id, quote.id], links)).toEqual(
      [original.id, quote.id],
    );
  });
  it("does not accept invented coverage or foreign search ids", async () => {
    const { task, notebook } = setup();
    const work = {
      summary: "研究已读取部分公开资料",
      unresolved: [],
      contradictions: [],
      rejectedHypotheses: [],
      nextActions: ["补充行业原始统计"],
      coverage: [
        {
          dimension: "region",
          item: "全球",
          status: "covered",
          evidenceIds: [],
          searchIds: [],
          note: "目前资料尚不充分",
        },
      ],
    };
    await expect(notebook.updateWork(task.id, work)).rejects.toMatchObject({
      code: "COVERAGE_WITHOUT_EVIDENCE",
    });
    await expect(
      notebook.updateWork(task.id, {
        ...work,
        coverage: [
          { ...work.coverage[0], status: "missing", searchIds: [randomUUID()] },
        ],
      }),
    ).rejects.toMatchObject({ code: "SEARCH_RECORD_NOT_FOUND" });
  });
  it("checks quoted character positions against the actual saved text", async () => {
    const { repo, task } = setup(),
      evidence = makeEvidence(task.id);
    await repo.saveEntity("evidence", evidence);
    const bundle = await repo.getBundle(task.id),
      start = evidence.content.indexOf(QUOTE);
    expect(() =>
      validateEvidenceLocations(
        [
          {
            evidenceId: evidence.id,
            quote: QUOTE,
            start,
            end: start + QUOTE.length,
          },
        ],
        bundle,
        NOW,
      ),
    ).not.toThrow();
    expect(() =>
      validateEvidenceLocations(
        [
          {
            evidenceId: evidence.id,
            quote: QUOTE,
            start: 0,
            end: QUOTE.length,
          },
        ],
        bundle,
        NOW,
      ),
    ).toThrowError(/字符位置/);
  });
});

describe("falsifiable hypotheses and independent report audit", () => {
  it("requires actual successful counter-search on the frozen proposition", async () => {
    const { task, notebook, service, consensus, prop, evidence } =
      await frozen();
    const candidate = {
      consensusId: consensus.id,
      propositionId: prop.id,
      title: "需求变化存在其他解释",
      statement: "公开样本增长判断可能由库存补充解释。",
      divergence: "需求增速的持续性可能低于公开观点",
      mechanism: "库存变化可能导致暂时的采购增长。",
      evidenceIds: [evidence.id],
      counterEvidenceSearch: "检索库存变化和最终需求增长的公开资料。",
      competingExplanations: ["最终需求确实持续增长"],
      falsifier: "后续公开数据表明增长具有持续性。",
      prediction: "后续季度需求增长将有所放缓。",
      resolutionDate: "2027-03-31",
      evidenceLocations: [{ evidenceId: evidence.id, quote: QUOTE }],
    };
    await expect(
      service.addHypothesis(task.id, candidate),
    ).rejects.toMatchObject({ code: "COUNTER_SEARCH_REQUIRED" });
    const failed = await notebook.recordSearch(task.id, {
      ...search,
      propositionId: prop.id,
      status: "failed",
      error: "网络超时",
    });
    await expect(
      service.addHypothesis(task.id, {
        ...candidate,
        counterSearchIds: [failed.id],
      }),
    ).rejects.toMatchObject({ code: "INVALID_COUNTER_SEARCH" });
    const actual = await notebook.recordSearch(task.id, {
      ...search,
      propositionId: prop.id,
    });
    const hypothesis = await service.addHypothesis(task.id, {
      ...candidate,
      counterSearchIds: [actual.id],
    });
    expect(hypothesis.counterSearchIds).toEqual([actual.id]);
    expect(hypothesis.propositionId).toBe(prop.id);
  });
  it("requires each key report claim to be audited in a separate trusted review", async () => {
    const { repo, task, notebook, service, evidence } = await frozen();
    const statement = "公开样本仅说明部分主体的需求增长观点。";
    const outline = await notebook.saveOutline(task.id, {
      title: "行业需求研究",
      sections: [
        {
          heading: "公开观点",
          question: "实际来源如何描述需求？",
          keyClaims: [{ statement, evidenceIds: [evidence.id] }],
          gaps: ["样本范围有限"],
        },
      ],
    });
    await service.saveReport(
      task.id,
      `${statement}目前无法证明全市场持有相同观点，后续需要扩大来源覆盖。[evidence:${evidence.id}]`,
    );
    const request = await service.prepareIndependentReview(task.id),
      review = fixtureReview(await repo.getBundle(task.id));
    expect(request.researchContextHash).toBeTruthy();
    expect(request.prompt).toContain(outline.sections[0]!.keyClaims[0]!.id);
    await expect(
      service.saveIndependentReview(task.id, request, review, reviewer()),
    ).rejects.toMatchObject({ code: "INCOMPLETE_CLAIM_AUDIT" });
    const audited = {
      ...review,
      claimAudits: [
        {
          outlineClaimId: outline.sections[0]!.keyClaims[0]!.id,
          statement,
          verdict: "supported",
          reason: "已核查该论断的来源主体与引文范围。",
          evidenceLocations: [{ evidenceId: evidence.id, quote: QUOTE }],
        },
      ],
    };
    const assessment = await service.saveIndependentReview(
      task.id,
      request,
      audited,
      reviewer(),
    );
    expect(assessment.passed).toBe(true);
    expect(await repo.listEntities(task.id, "claim_audits")).toHaveLength(1);
  });
  it("does not let optimistic dimension scores override a contradicted claim", async () => {
    const { repo, task, notebook, service, evidence } = await frozen();
    const statement = "公开资料完全证明了全球市场共同预期。";
    const outline = await notebook.saveOutline(task.id, {
      title: "行业需求研究",
      sections: [
        {
          heading: "共识判断",
          question: "样本是否足以代表市场？",
          keyClaims: [{ statement, evidenceIds: [evidence.id] }],
          gaps: [],
        },
      ],
    });
    await service.saveReport(
      task.id,
      `${statement}报告引用了保存的原始资料并需要接受独立核查。[evidence:${evidence.id}]`,
    );
    const request = await service.prepareIndependentReview(task.id);
    const review = {
      ...fixtureReview(await repo.getBundle(task.id)),
      claimAudits: [
        {
          outlineClaimId: outline.sections[0]!.keyClaims[0]!.id,
          statement,
          verdict: "contradicted",
          reason: "原文只包含一个主体的观点，无法证明全球一致预期。",
          evidenceLocations: [{ evidenceId: evidence.id, quote: QUOTE }],
        },
      ],
    };
    const result = await service.saveIndependentReview(
      task.id,
      request,
      review,
      reviewer(),
    );
    expect(result.passed).toBe(false);
    expect(result.findings).toContainEqual(
      expect.objectContaining({
        code: "REPORT_CLAIM_CONTRADICTED",
        severity: "error",
      }),
    );
  });
  it("invalidates review after evidence-backed outline revision", async () => {
    const { task, notebook, service, evidence } = await frozen();
    const outline = {
      title: "行业需求研究",
      sections: [
        {
          heading: "公开观点",
          question: "实际来源如何描述需求？",
          keyClaims: [
            { statement: "公开样本表示需求增长。", evidenceIds: [evidence.id] },
          ],
          gaps: [],
        },
      ],
    };
    await notebook.saveOutline(task.id, outline);
    await service.saveReport(
      task.id,
      `公开样本表示需求增长。这个结论只适用于有限样本，需要进一步核查。[evidence:${evidence.id}]`,
    );
    const request = await service.prepareIndependentReview(task.id);
    await notebook.saveOutline(task.id, {
      ...outline,
      title: "新的行业需求研究",
    });
    await expect(
      service.saveIndependentReview(task.id, request, {}, reviewer()),
    ).rejects.toMatchObject({ code: "STALE_INDEPENDENT_REVIEW" });
  });
});

describe("v2 admission and report binding", () => {
  it("does not let a new task omit the sampling plan and inherit legacy admission", async () => {
    const { repo, task, service } = setup();
    await service.freezeCriteria(task.id, { criteria: defaultCriteria });
    const evidence = makeEvidence(task.id);
    await repo.saveEntity("evidence", evidence);
    const claim = await service.addClaim(task.id, claimInput(evidence.id));
    await repo.updateTask(task.id, { researchVersion: 2 });
    await expect(
      service.addClaim(task.id, claimInput(evidence.id)),
    ).rejects.toMatchObject({ code: "SAMPLING_PLAN_REQUIRED" });
    await expect(
      service.freezeConsensus(task.id, consensusInput([claim.id])),
    ).rejects.toMatchObject({ code: "SAMPLING_PLAN_REQUIRED" });
    await expect(
      service.saveReport(
        task.id,
        `这是一段用于验证新架构任务必须登记采样范围的报告，不能利用旧路径省略研究依据。[evidence:${evidence.id}]`,
      ),
    ).rejects.toMatchObject({ code: "SAMPLING_PLAN_REQUIRED" });
    await expect(
      service.prepareIndependentReview(task.id),
    ).rejects.toMatchObject({ code: "SAMPLING_PLAN_REQUIRED" });
  });
  it("refuses an outline without key claims", async () => {
    const { task, notebook } = setup();
    await notebook.saveSamplingPlan(task.id, plan);
    await expect(
      notebook.saveOutline(task.id, {
        title: "需求研究结构",
        sections: [
          {
            heading: "研究结论",
            question: "需求是否增长？",
            keyClaims: [],
            gaps: [],
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "EMPTY_REPORT_OUTLINE" });
  });
  it("requires key claims in visible report text and permits normal inline formatting", async () => {
    const { task, notebook, service, evidence } = await frozen();
    const statement = "公开样本表示需求增长。";
    await notebook.saveOutline(task.id, {
      title: "需求研究结构",
      sections: [
        {
          heading: "研究结论",
          question: "需求是否增长？",
          keyClaims: [{ statement, evidenceIds: [evidence.id] }],
          gaps: [],
        },
      ],
    });
    for (const hidden of [
      `<!-- ${statement} -->`,
      `\`\`\`text\n${statement}\n\`\`\``,
    ]) {
      await expect(
        service.saveReport(
          task.id,
          `${hidden}\n\n本文介绍资料来源，已登记的关键论断被放在不可用于正文核查的位置。[evidence:${evidence.id}]`,
        ),
      ).rejects.toMatchObject({ code: "OUTLINE_CLAIM_NOT_IN_REPORT" });
    }
    await expect(
      service.saveReport(
        task.id,
        `公开样本表示**需求增长**。这项结论只描述原文所包含的有限样本，不代表整个市场。[evidence:${evidence.id}]`,
      ),
    ).resolves.toMatchObject({ id: task.id });
  });
  it("prevents a reviewer from substituting a different true sentence for the required claim", async () => {
    const { repo, task, notebook, service, evidence } = await frozen();
    const statement = "公开样本表示需求增长。",
      substitution = "研究报告已引用公开资料。";
    const outline = await notebook.saveOutline(task.id, {
      title: "需求研究结构",
      sections: [
        {
          heading: "研究结论",
          question: "需求是否增长？",
          keyClaims: [{ statement, evidenceIds: [evidence.id] }],
          gaps: [],
        },
      ],
    });
    await service.saveReport(
      task.id,
      `${statement}${substitution}这项结论仍然需要检查样本覆盖范围。[evidence:${evidence.id}]`,
    );
    const request = await service.prepareIndependentReview(task.id);
    await expect(
      service.saveIndependentReview(
        task.id,
        request,
        {
          ...fixtureReview(await repo.getBundle(task.id)),
          claimAudits: [
            {
              outlineClaimId: outline.sections[0]?.keyClaims[0]?.id,
              statement: substitution,
              verdict: "supported",
              reason: "核查了一条不同的实际原句。",
              evidenceLocations: [{ evidenceId: evidence.id, quote: QUOTE }],
            },
          ],
        },
        reviewer(),
      ),
    ).rejects.toMatchObject({ code: "AUDIT_CLAIM_MISMATCH" });
  });
  it("binds deterministic calculations to section claims, final citations, and review material", async () => {
    const { repo, task, notebook, service, evidence } = await frozen();
    const other = makeEvidence(task.id, {
      sourceGroup: "other-company",
      content: "本年度营业收入为100元，这是用于软件验证的合成资料。",
    });
    await repo.saveEntity("evidence", other);
    const calculation = {
      id: randomUUID(),
      taskId: task.id,
      operation: "sum",
      values: ["100", "200"],
      result: "300",
      unit: "元",
      evidenceIds: [evidence.id, other.id],
    };
    await repo.saveEntity("calculations", calculation);
    const statement = "所列收入合计为300元。";
    const section = {
      heading: "收入计算",
      question: "合计收入是多少？",
      keyClaims: [{ statement, evidenceIds: [evidence.id] }],
      calculationIds: [calculation.id],
      gaps: [],
    };
    await expect(
      notebook.saveOutline(task.id, {
        title: "收入计算研究",
        sections: [section],
      }),
    ).rejects.toMatchObject({ code: "UNLINKED_CALCULATION_EVIDENCE" });
    await notebook.saveOutline(task.id, {
      title: "收入计算研究",
      sections: [
        {
          ...section,
          keyClaims: [{ statement, evidenceIds: [evidence.id, other.id] }],
        },
      ],
    });
    await expect(
      service.saveReport(
        task.id,
        `${statement}计算汇总所列两个原始来源，读者需要核查相同期间与单位。[evidence:${evidence.id}]`,
      ),
    ).rejects.toMatchObject({ code: "UNREFERENCED_CALCULATION_EVIDENCE" });
    await service.saveReport(
      task.id,
      `${statement}计算汇总所列两个原始来源，读者需要核查相同期间与单位。[evidence:${evidence.id}] [evidence:${other.id}]`,
    );
    const request = await service.prepareIndependentReview(task.id);
    expect(request.prompt).toContain(calculation.id);
    expect(request.prompt).toContain('"result":"300"');
    await repo.saveEntity("calculations", { ...calculation, result: "999" });
    await expect(
      service.saveIndependentReview(task.id, request, {}, reviewer()),
    ).rejects.toMatchObject({ code: "STALE_INDEPENDENT_REVIEW" });
  });
});

describe("verified document locations", () => {
  it("accepts a proven Docling page and table reference with UTF-16 positions", async () => {
    const { repo, task } = setup();
    const content = `📄原文开头\n\n${QUOTE}\n\n第二段内容`,
      start = content.indexOf(QUOTE),
      end = start + QUOTE.length;
    const evidence = makeEvidence(task.id, {
      kind: "pdf",
      content,
      metadata: {
        extractionMethod: "docling",
        locators: [
          { kind: "table", ref: "#/tables/0", pages: [7], start, end },
        ],
      },
    });
    await repo.saveEntity("evidence", evidence);
    const bundle = await repo.getBundle(task.id);
    expect(() =>
      validateEvidenceLocations(
        [
          {
            evidenceId: evidence.id,
            quote: QUOTE,
            page: 7,
            table: "#/tables/0",
            start,
            end,
          },
        ],
        bundle,
        NOW,
      ),
    ).not.toThrow();
    for (const patch of [
      { page: 8 },
      { table: "#/tables/1" },
      { page: 7, table: "其他表格" },
    ])
      expect(() =>
        validateEvidenceLocations(
          [{ evidenceId: evidence.id, quote: QUOTE, ...patch }],
          bundle,
          NOW,
        ),
      ).toThrowError(/无法证明/);
  });
  it("rejects invented pages, mismatched block text, and ambiguous multi-page tables", async () => {
    const { repo, task } = setup();
    for (const metadata of [
      {},
      {
        extractionMethod: "docling",
        locators: [
          { kind: "text", ref: "#/texts/0", pages: [7], start: 0, end: 5 },
        ],
      },
      {
        extractionMethod: "docling",
        locators: [
          {
            kind: "table",
            ref: "#/tables/0",
            pages: [6, 7],
            start: 0,
            end: 50,
          },
        ],
      },
      {
        extractionMethod: "docling",
        locators: [
          { kind: "text", ref: "#/texts/0", pages: [7], start: 0, end: 100000 },
        ],
      },
    ]) {
      const evidence = makeEvidence(task.id, { metadata });
      await repo.saveEntity("evidence", evidence);
      const bundle = await repo.getBundle(task.id);
      expect(() =>
        validateEvidenceLocations(
          [{ evidenceId: evidence.id, quote: QUOTE, page: 7 }],
          bundle,
          NOW,
        ),
      ).toThrowError(/无法证明/);
    }
  });
});
