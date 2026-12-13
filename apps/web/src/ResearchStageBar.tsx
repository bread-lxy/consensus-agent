import type { NetworkStageStatus } from "./activity-network-model";
const researchStages = [
  { id: "scope", label: "研究范围", target: null },
  { id: "evidence", label: "证据资料", target: "evidence" },
  { id: "consensus", label: "共识与分歧", target: "consensus" },
  { id: "hypotheses", label: "待验证判断", target: "hypotheses" },
  { id: "report", label: "报告与核查", target: "report" },
] as const;

export function ResearchStageBar({ statuses, openArtifact }: { statuses: NetworkStageStatus[]; openArtifact: (target: string) => void }) {
  return (
    <nav className="research-stage-bar" aria-label="研究阶段">
      {researchStages.map((stage, index) => {
        const state =
          statuses[index] === "completed"
            ? "complete"
            : statuses[index] === "active" || statuses[index] === "waiting"
              ? "active"
              : "upcoming";
        const content = (
          <>
            <span className="research-stage-index">
              {statuses[index] === "completed" ? "✓" : index + 1}
            </span>
            <span>{stage.label}</span>
          </>
        );
        return stage.target ? (
          <button
            type="button"
            key={stage.id}
            className="research-stage"
            data-state={state}
            onClick={() => openArtifact(stage.target)}
          >
            {content}
          </button>
        ) : (
          <span key={stage.id} className="research-stage" data-state={state}>
            {content}
          </span>
        );
      })}
    </nav>
  );
}
