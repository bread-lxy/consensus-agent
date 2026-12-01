import { randomUUID } from "node:crypto";
import type {
  ImprovementExperience,
  ResearchEvent,
  ResearchRepository,
} from "@consensus/contracts";
import {
  contextHash,
  evaluationTaskset,
  RUBRIC_VERSION,
  sha256,
} from "../domain/index.js";

export interface ExperienceSource
  extends Pick<ResearchRepository, "getBundle"> {
  getSetting<T>(key: string): Promise<T | null>;
  listEvents(taskId: string, after?: number): Promise<ResearchEvent[]>;
}
const terminal = new Set([
  "completed",
  "completed_with_gaps",
  "failed",
  "cancelled",
]);
const confirmationQuestions = new Set(
  evaluationTaskset.tasks
    .filter((task) => task.split === "heldout")
    .map((task) => task.question),
);

/** Store observable failures, repairs and outcomes, with links back to their original records. */
export async function collectResearchExperience(
  repo: ExperienceSource,
  ownerId: string,
  taskId: string,
  now = new Date(),
): Promise<ImprovementExperience | null> {
  const bundle = await repo.getBundle(taskId);
  if (bundle.task.ownerId !== ownerId || !terminal.has(bundle.task.status))
    return null;
  // Evaluation material has its own isolated feedback path. Never ingest confirmation material into memory.
  if (
    confirmationQuestions.has(bundle.task.question) ||
    (await repo.getSetting("evaluation-task:" + taskId)) ||
    (await repo.getSetting("evolution-task:" + taskId))
  )
    return null;
  const events = await repo.listEvents(taskId);
  const assessments = bundle.assessments.filter(
    (assessment) => assessment.rubricVersion === RUBRIC_VERSION,
  );
  const evidence: ImprovementExperience["evidence"] = [];
  for (const assessment of assessments) {
    for (const finding of assessment.findings) {
      evidence.push({
        taskId,
        reference: "assessment:" + assessment.id,
        detail: JSON.stringify({
          revision: assessment.revision,
          kind: assessment.kind,
          code: finding.code,
          severity: finding.severity,
          message: finding.message.slice(0, 1800),
          evidenceIds: finding.evidenceIds.slice(0, 12),
        }).slice(0, 4000),
      });
    }
  }
  const outcomes = bundle.hypotheses.filter(
    (hypothesis) => hypothesis.resolution,
  );
  for (const hypothesis of outcomes) {
    evidence.push({
      taskId,
      reference: "hypothesis:" + hypothesis.id,
      detail: JSON.stringify({
        statement: hypothesis.statement.slice(0, 1800),
        prediction: hypothesis.prediction.slice(0, 800),
        resolution: hypothesis.resolution,
      }).slice(0, 4000),
    });
  }
  const toolEvents = events.filter((event) => event.type === "tool");
  const toolCounts = new Map<string, number>();
  for (const event of toolEvents) {
    // Do not copy arbitrary tool arguments, output, URLs, credentials or user messages into optimizer memory.
    const name =
      typeof event.data.tool === "string"
        ? event.data.tool
        : typeof event.data.type === "string"
          ? event.data.type
          : "tool";
    const status =
      typeof event.data.status === "string" ? event.data.status : "observed";
    const key = name.slice(0, 120) + ":" + status.slice(0, 40);
    toolCounts.set(key, (toolCounts.get(key) ?? 0) + 1);
  }
  const current = assessments.filter(
    (assessment) => assessment.revision === bundle.task.revision,
  );
  const summary = {
    status: bundle.task.status,
    researchRevision: bundle.task.revision,
    evidenceCount: bundle.evidence.length,
    consensusCount: bundle.consensus.length,
    hypothesisCount: bundle.hypotheses.length,
    outcomeCount: outcomes.length,
    reportedExecutionError: Boolean(bundle.task.error),
    assessments: current.map((assessment) => ({
      id: assessment.id,
      kind: assessment.kind,
      passed: assessment.passed,
      dimensions: assessment.dimensions.map(({ key, score }) => ({
        key,
        score,
      })),
    })),
    toolObservations: Object.fromEntries([...toolCounts].slice(0, 60)),
    observedRepairs: Math.max(
      0,
      new Set(assessments.map((assessment) => assessment.revision)).size - 1,
    ),
  };
  const material = JSON.stringify({
    taskId,
    revision: bundle.task.revision,
    contextHash: contextHash(bundle),
    summary,
    outcomes: outcomes.map((hypothesis) => ({
      id: hypothesis.id,
      resolution: hypothesis.resolution,
    })),
  });
  return {
    id: randomUUID(),
    ownerId,
    taskId,
    runId: null,
    revisionId: null,
    kind: outcomes.length
      ? "outcome"
      : summary.observedRepairs
        ? "correction"
        : "research",
    problem: bundle.task.question.slice(0, 12000),
    evidence: evidence.slice(0, 100),
    hypothesis: "",
    observed: JSON.stringify(summary).slice(0, 24000),
    verdict: "unverified",
    modelContext: JSON.stringify({
      strategyVersion: bundle.task.strategyVersion,
      model: bundle.task.model,
      providerId: bundle.task.modelBinding?.providerId ?? null,
      rubricVersion: RUBRIC_VERSION,
    }),
    fingerprint: sha256(material),
    createdAt: now.toISOString(),
  };
}

/** Candidate diagnostics are visible to the improver only for explicitly tagged development executions. */
export async function collectDevelopmentEvidence(
  repo: ExperienceSource,
  ownerId: string,
  taskIds: string[],
): Promise<ImprovementExperience["evidence"]> {
  const evidence: ImprovementExperience["evidence"] = [];
  for (const taskId of taskIds) {
    const mapping = await repo.getSetting<{ ownerId: string; split: string }>(
      "evolution-task:" + taskId,
    );
    if (!mapping || mapping.ownerId !== ownerId || mapping.split !== "dev")
      continue;
    const bundle = await repo.getBundle(taskId);
    if (
      bundle.task.ownerId !== ownerId ||
      confirmationQuestions.has(bundle.task.question)
    )
      continue;
    const assessments = bundle.assessments.filter(
      (assessment) =>
        assessment.revision === bundle.task.revision &&
        assessment.rubricVersion === RUBRIC_VERSION,
    );
    const findings = assessments.flatMap((assessment) =>
      assessment.findings.map((finding) => ({
        assessmentId: assessment.id,
        kind: assessment.kind,
        code: finding.code,
        severity: finding.severity,
        message: finding.message.slice(0, 350),
      })),
    );
    const actions = assessments
      .flatMap((assessment) => assessment.suggestedActions)
      .slice(0, 4);
    const tools = (await repo.listEvents(taskId))
      .filter(
        (event) => event.type === "tool" && event.data.status !== "running",
      )
      .slice(-10)
      .map((event) => ({
        tool:
          typeof event.data.tool === "string"
            ? event.data.tool.slice(0, 100)
            : "tool",
        status:
          typeof event.data.status === "string"
            ? event.data.status.slice(0, 40)
            : "observed",
      }));
    evidence.push({
      taskId,
      reference: "development-task:" + taskId,
      detail: JSON.stringify({
        status: bundle.task.status,
        revision: bundle.task.revision,
        reportedExecutionError: Boolean(bundle.task.error),
        evidenceCount: bundle.evidence.length,
        findings: findings.slice(0, 4),
        suggestedActions: actions.map((action) => action.slice(0, 300)),
        tools,
      }).slice(0, 4000),
    });
  }
  return evidence.slice(0, 100);
}
