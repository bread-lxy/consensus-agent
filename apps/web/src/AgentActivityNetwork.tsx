// biome-ignore-all lint/a11y/useSemanticElements: interactive SVG groups preserve the network layout.
import type {
  ConversationState,
  ResearchEvent,
  ResearchTask,
  WorkRun,
} from "@consensus/contracts";
import { ChevronDown, Circle, Radio, Sparkles } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { eventSummary, phaseLabel } from "./model";
import "./AgentActivityNetwork.css";

const EVENT_TYPES = new Set([
  "phase",
  "tool",
  "assessment",
  "report.updated",
  "runtime",
]);

const STAGES = [
  {
    id: "scope",
    label: "研究范围",
    matches: ["scope", "clarification", "planning"],
  },
  {
    id: "evidence",
    label: "证据资料",
    matches: ["sampling", "collection", "evidence", "research"],
  },
  { id: "consensus", label: "共识与分歧", matches: ["consensus"] },
  {
    id: "hypotheses",
    label: "待验证判断",
    matches: ["hypotheses", "directed_research", "verification"],
  },
  {
    id: "report",
    label: "报告与核查",
    matches: ["review", "assessment", "revision", "report", "completed"],
  },
] as const;

type NetworkStatus = "idle" | "active" | "waiting" | "completed" | "failed";

type EventNode = {
  event: ResearchEvent;
  label: string;
  detail: string;
  stageIndex: number;
  status: NetworkStatus;
  operationId: string;
};

export type AgentActivityNetworkProps = {
  task: ResearchTask;
  events: ResearchEvent[];
  runs: WorkRun[];
  stage: ConversationState["stage"];
  onOpenEvent: (eventId: string) => void;
};

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function phaseValue(event: ResearchEvent): string {
  return (
    stringValue(event.data.phase) ||
    stringValue(event.data.stage) ||
    stringValue(event.data.operationLabel) ||
    stringValue(event.data.operation) ||
    ""
  ).toLowerCase();
}

function stageIndexFor(value: string): number {
  const index = STAGES.findIndex((stage) =>
    stage.matches.some((match) => value.includes(match)),
  );
  return index === -1 ? 0 : index;
}

function statusFor(event: ResearchEvent): NetworkStatus {
  const status = stringValue(event.data.status).toLowerCase();
  if (["failed", "error", "cancelled", "interrupted"].includes(status))
    return "failed";
  if (["running", "pending", "started"].includes(status)) return "active";
  if (["waiting", "waiting_user", "waiting_provider"].includes(status))
    return "waiting";
  if (event.type === "assessment" && event.data.passed === false)
    return "failed";
  return "completed";
}

function runStatus(run: WorkRun | undefined): NetworkStatus {
  if (!run) return "idle";
  if (run.status === "running") return "active";
  if (run.status === "waiting_user") return "waiting";
  if (run.status === "failed" || run.status === "interrupted") return "failed";
  return "completed";
}

function stageIndexForTask(
  task: ResearchTask,
  stage: ConversationState["stage"],
): number {
  if (task.status === "completed" || task.status === "completed_with_gaps")
    return STAGES.length - 1;
  const value = `${task.phase} ${stage}`.toLowerCase();
  return stageIndexFor(value);
}

function stableNumber(value: string): number {
  let hash = 0;
  for (let index = 0; index < value.length; index += 1) {
    hash = (hash * 31 + value.charCodeAt(index)) | 0;
  }
  return Math.abs(hash);
}

function compactText(value: string, limit = 34): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length > limit
    ? `${normalized.slice(0, limit - 1)}…`
    : normalized;
}

function buildEventNodes(
  events: ResearchEvent[],
  activeRun: WorkRun | undefined,
): EventNode[] {
  const operations = new Map<string, ResearchEvent>();
  for (const event of events) {
    if (!EVENT_TYPES.has(event.type)) continue;
    const operationId = String(
      event.data.operationId ??
        event.data.itemId ??
        event.data.runId ??
        event.id,
    );
    const previous = operations.get(operationId);
    operations.set(operationId, {
      ...(previous ?? event),
      id: event.id,
      timestamp: previous?.timestamp ?? event.timestamp,
      data: { ...(previous?.data ?? {}), ...event.data },
    });
  }
  return [...operations.values()]
    .sort((left, right) => left.timestamp.localeCompare(right.timestamp))
    .slice(-8)
    .map((event) => {
      const summary = eventSummary(event);
      const detail = summary.detail || summary.label;
      const eventRunId = stringValue(event.data.runId);
      const belongsToActiveRun = Boolean(
        activeRun && eventRunId === activeRun.id,
      );
      const status = statusFor(event);
      return {
        event,
        label: compactText(summary.label, 24),
        detail: compactText(detail, 46),
        stageIndex: stageIndexFor(phaseValue(event)),
        status:
          belongsToActiveRun && status === "completed" && !event.data.status
            ? "active"
            : status,
        operationId: String(
          event.data.operationId ??
            event.data.itemId ??
            event.data.runId ??
            event.id,
        ),
      };
    });
}

function statusLabel(status: NetworkStatus): string {
  return {
    idle: "未开始",
    active: "进行中",
    waiting: "等待确认",
    completed: "已完成",
    failed: "需要检查",
  }[status];
}

export function AgentActivityNetwork({
  task,
  events,
  runs,
  stage,
  onOpenEvent,
}: AgentActivityNetworkProps) {
  const [expanded, setExpanded] = useState(true);
  const activeRun = useMemo(
    () =>
      runs.find(
        (run) => run.status === "running" || run.status === "waiting_user",
      ) ??
      [...runs].sort((left, right) =>
        right.updatedAt.localeCompare(left.updatedAt),
      )[0],
    [runs],
  );
  const activeIndex = stageIndexForTask(task, stage);
  const eventNodes = useMemo(
    () => buildEventNodes(events, activeRun),
    [activeRun, events],
  );
  const currentStatus = activeRun
    ? runStatus(activeRun)
    : task.status === "completed" || task.status === "completed_with_gaps"
      ? "completed"
      : task.status === "waiting_user"
        ? "waiting"
        : task.status === "failed" || task.status === "cancelled"
          ? "failed"
          : "idle";
  const currentActivity =
    activeRun?.status === "waiting_user"
      ? "等待确认后继续"
      : activeRun?.activity ||
        eventNodes[eventNodes.length - 1]?.detail ||
        `当前阶段：${STAGES[activeIndex]?.label ?? phaseLabel(task.phase)}`;

  useEffect(() => {
    const media = window.matchMedia?.("(max-width: 780px)");
    if (!media) return undefined;
    const sync = () => setExpanded(!media.matches);
    sync();
    media.addEventListener?.("change", sync);
    return () => media.removeEventListener?.("change", sync);
  }, []);

  const stageX = [76, 230, 380, 530, 684];
  const eventPositions = eventNodes.map((node, index) => {
    const sameStage = eventNodes.filter(
      (candidate) => candidate.stageIndex === node.stageIndex,
    );
    const slot = sameStage.findIndex(
      (candidate) => candidate.event.id === node.event.id,
    );
    const direction = slot % 2 === 0 ? -1 : 1;
    const distance = 34 + Math.floor(slot / 2) * 25;
    const x = (stageX[node.stageIndex] ?? stageX[0]!) + direction * distance;
    const y = 46 + ((stableNumber(node.event.id) + index) % 3) * 25;
    return { node, x, y };
  });

  return (
    <section
      className="agent-network-card"
      aria-labelledby="agent-network-title"
    >
      <header className="agent-network-header">
        <div>
          <div className="agent-network-kicker">
            <Radio size={13} aria-hidden="true" />
            <span>RESEARCH TRACE</span>
          </div>
          <h2 id="agent-network-title">执行脉络</h2>
          <p>查看当前研究阶段与最近的工作记录。</p>
        </div>
        <button
          type="button"
          className="agent-network-toggle"
          aria-expanded={expanded}
          aria-controls="agent-network-content"
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? "收起" : "展开"}
          <ChevronDown size={15} aria-hidden="true" />
        </button>
      </header>

      <div className="agent-network-summary" aria-live="polite">
        <span className={`agent-network-status status-${currentStatus}`}>
          <span className="agent-network-status-dot" aria-hidden="true" />
          {statusLabel(currentStatus)}
        </span>
        <span className="agent-network-activity">
          {compactText(currentActivity, 88)}
        </span>
      </div>

      <div id="agent-network-content" hidden={!expanded}>
        <div className="agent-network-canvas">
          <svg
            viewBox="0 0 760 180"
            role="img"
            aria-labelledby="agent-network-graphic-title agent-network-graphic-desc"
          >
            <title id="agent-network-graphic-title">
              研究阶段与近期执行事件
            </title>
            <desc id="agent-network-graphic-desc">
              五个研究阶段由细线连接，近期执行事件以彩色节点显示，选择节点可以查看完整事件。
            </desc>
            {stageX.slice(0, -1).map((x, index) => {
              const stage = STAGES[index]!;
              const nextX = stageX[index + 1]!;
              return (
                <line
                  key={`stage-edge-${stage.id}`}
                  className={`agent-network-edge ${index < activeIndex ? "is-complete" : ""}`}
                  x1={x + 23}
                  y1="100"
                  x2={nextX - 23}
                  y2="100"
                />
              );
            })}
            {eventPositions.map(({ node, x, y }) => (
              <line
                key={`event-edge-${node.event.id}`}
                className={`agent-network-event-edge status-${node.status}`}
                x1={stageX[node.stageIndex] ?? stageX[0]!}
                y1="100"
                x2={x}
                y2={y}
              />
            ))}
            {stageX.map((x, index) => {
              const stage = STAGES[index]!;
              const status: NetworkStatus =
                index < activeIndex
                  ? "completed"
                  : index === activeIndex
                    ? currentStatus
                    : "idle";
              return (
                <g
                  key={stage.id}
                  className={`agent-network-stage status-${status}`}
                >
                  <circle cx={x} cy="100" r="22" />
                  <text x={x} y="104" textAnchor="middle">
                    {index + 1}
                  </text>
                  <text
                    className="agent-network-stage-label"
                    x={x}
                    y="145"
                    textAnchor="middle"
                  >
                    {stage.label}
                  </text>
                </g>
              );
            })}
            {eventPositions.map(({ node, x, y }) => {
              const labelOnLeft = x > 610;
              return (
                <g
                  key={node.event.id}
                  className={`agent-network-event status-${node.status}`}
                  // biome-ignore lint/a11y/useSemanticElements: SVG groups preserve the network layout while exposing keyboard activation.
                  role="button"
                  tabIndex={0}
                  aria-label={`${node.label}，${statusLabel(node.status)}。点击查看详细事件`}
                  onClick={() => onOpenEvent(node.event.id)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      onOpenEvent(node.event.id);
                    }
                  }}
                >
                  <circle
                    cx={x}
                    cy={y}
                    r={5 + (stableNumber(node.operationId) % 5)}
                  />
                  <text
                    className="agent-network-event-label"
                    x={labelOnLeft ? x - 10 : x + 10}
                    y={y - 8}
                    textAnchor={labelOnLeft ? "end" : "start"}
                  >
                    {node.label}
                  </text>
                  <title>{`${node.label} · ${statusLabel(node.status)}${node.detail ? ` · ${node.detail}` : ""}`}</title>
                </g>
              );
            })}
          </svg>
        </div>

        <div className="agent-network-mobile-list">
          {STAGES.map((stageItem, index) => {
            const status: NetworkStatus =
              index < activeIndex
                ? "completed"
                : index === activeIndex
                  ? currentStatus
                  : "idle";
            const related = eventNodes.filter(
              (node) => node.stageIndex === index,
            );
            return (
              <div className="agent-network-mobile-stage" key={stageItem.id}>
                <span className={`agent-network-mobile-index status-${status}`}>
                  {index < activeIndex ? "✓" : index + 1}
                </span>
                <div>
                  <strong>{stageItem.label}</strong>
                  <span>{statusLabel(status)}</span>
                  {related.map((node) => (
                    <button
                      type="button"
                      className="agent-network-mobile-event"
                      key={node.event.id}
                      onClick={() => onOpenEvent(node.event.id)}
                    >
                      <Circle size={8} aria-hidden="true" />
                      {node.label}
                    </button>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <footer className="agent-network-footer">
        <span>
          <Sparkles size={13} aria-hidden="true" /> 最近执行脉络
        </span>
        <span>{eventNodes.length} 条记录</span>
      </footer>
    </section>
  );
}
