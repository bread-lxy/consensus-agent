import {
  AgentRevision,
  EvolutionDiagnostics,
  type EvolutionOverview,
  EvolutionRun,
  type EvolutionStartInput,
} from "@consensus/contracts";
import { request } from "./api";

const base = "/api/evolution";
const post = <T>(path: string, body?: unknown) =>
  request<T>(path, {
    method: "POST",
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
async function runAction(id: string, action: string) {
  const result = await post<{ run: EvolutionRun }>(
    `${base}/runs/${encodeURIComponent(id)}/${action}`,
  );
  return EvolutionRun.parse(result.run);
}
export const evolutionApi = {
  diagnostics: async () =>
    EvolutionDiagnostics.parse(await post(`${base}/diagnostics`)),
  overview: () => request<EvolutionOverview>(base),
  start: async (input: EvolutionStartInput) =>
    EvolutionRun.parse(
      (await post<{ run: EvolutionRun }>(`${base}/runs`, input)).run,
    ),
  pause: (id: string) => runAction(id, "pause"),
  resume: (id: string) => runAction(id, "resume"),
  cancel: (id: string) => runAction(id, "cancel"),
  confirm: (id: string) => runAction(id, "confirm"),
  approve: async (revision: AgentRevision, runId: string) =>
    AgentRevision.parse(
      (
        await post<{ revision: AgentRevision }>(
          `${base}/revisions/${encodeURIComponent(revision.id)}/approve`,
          { runId, contentHash: revision.contentHash },
        )
      ).revision,
    ),
  activate: async (revision: AgentRevision) =>
    AgentRevision.parse(
      (
        await post<{ revision: AgentRevision }>(
          `${base}/revisions/${encodeURIComponent(revision.id)}/activate`,
          { contentHash: revision.contentHash },
        )
      ).revision,
    ),
  rollback: async (revision: AgentRevision) =>
    AgentRevision.parse(
      (
        await post<{ revision: AgentRevision }>(`${base}/rollback`, {
          revisionId: revision.id,
          contentHash: revision.contentHash,
        })
      ).revision,
    ),
};
