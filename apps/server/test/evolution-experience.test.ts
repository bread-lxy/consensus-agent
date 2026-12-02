import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { evaluationTaskset } from "../src/domain/index.js";
import {
  collectDevelopmentEvidence,
  collectResearchExperience,
} from "../src/evolution/experience.js";
import {
  MemoryRepository,
  makeTask,
  prepareResearch,
} from "./domain-fixtures.js";

class ExperienceRepository extends MemoryRepository {
  async listEvents(taskId: string) {
    return this.events.filter((event) => event.taskId === taskId);
  }
}
async function fixture() {
  const repo = new ExperienceRepository();
  const ownerId = randomUUID();
  const task = makeTask(repo, { ownerId });
  const { service } = await prepareResearch({ repo, task });
  await service.assess(task.id);
  await repo.updateTask(task.id, { status: "completed" });
  return { repo, ownerId, task };
}
describe("research experience isolation", () => {
  it("rejects other accounts and every evaluation task", async () => {
    const { repo, ownerId, task } = await fixture();
    expect(
      await collectResearchExperience(repo, randomUUID(), task.id),
    ).toBeNull();
    await repo.setSetting("evaluation-task:" + task.id, { model: "fixture" });
    expect(await collectResearchExperience(repo, ownerId, task.id)).toBeNull();
  });
  it("rejects confirmation questions even if they were submitted as ordinary tasks", async () => {
    const { repo, ownerId, task } = await fixture();
    await repo.updateTask(task.id, {
      question: evaluationTaskset.tasks.find(
        (entry) => entry.split === "heldout",
      )!.question,
    });
    expect(await collectResearchExperience(repo, ownerId, task.id)).toBeNull();
  });
  it("records observable behavior with stable fingerprints and no raw tool credentials", async () => {
    const { repo, ownerId, task } = await fixture();
    await repo.appendEvent(task.id, "tool", {
      tool: "source_fetch",
      status: "failed",
      arguments: { apiKey: "secret-fixture" },
      output: "secret-fixture",
    });
    const first = await collectResearchExperience(repo, ownerId, task.id);
    const second = await collectResearchExperience(repo, ownerId, task.id);
    expect(first?.fingerprint).toBe(second?.fingerprint);
    expect(first?.verdict).toBe("unverified");
    expect(first?.observed).toContain("source_fetch:failed");
    expect(JSON.stringify(first)).not.toContain("secret-fixture");
    expect(first?.modelContext).toContain("research-integrity-v2");
  });
  it("exposes diagnostics only from owned development tasks", async () => {
    const { repo, ownerId, task } = await fixture();
    await repo.setSetting("evolution-task:" + task.id, {
      ownerId,
      split: "dev",
    });
    await repo.appendEvent(task.id, "tool", {
      tool: "source_fetch",
      status: "failed",
      arguments: { apiKey: "private-fixture" },
    });
    const diagnostics = await collectDevelopmentEvidence(repo, ownerId, [
      task.id,
    ]);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.detail).toContain("source_fetch");
    expect(JSON.stringify(diagnostics)).not.toContain("private-fixture");
    expect(
      await collectDevelopmentEvidence(repo, randomUUID(), [task.id]),
    ).toEqual([]);
    await repo.setSetting("evolution-task:" + task.id, {
      ownerId,
      split: "heldout",
    });
    expect(await collectDevelopmentEvidence(repo, ownerId, [task.id])).toEqual(
      [],
    );
  });
});
