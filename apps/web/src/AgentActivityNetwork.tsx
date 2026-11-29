// biome-ignore-all lint/a11y/useSemanticElements: interactive SVG groups preserve the network layout.
import type {
  ConversationState,
  ResearchEvent,
  ResearchTask,
  WorkRun,
} from "@consensus/contracts";
import { ChevronDown, Circle, Radio, Sparkles } from "lucide-react";
import { createPortal } from "react-dom";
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

  const stagePoints = [
    { x: 110, y: 72 },
    { x: 176, y: 132 },
    { x: 148, y: 258 },
    { x: 72, y: 258 },
    { x: 44, y: 132 },
  ];
  const ambientNodes = Array.from({ length: 18 }, (_, index) => {
    const hash = stableNumber(`ambient:${task.id}:${index}`);
    const angle = (hash % 360) * (Math.PI / 180);
    const radiusX = 70 + (hash % 42);
    const radiusY = 88 + (hash % 68);
    return {
      x: Math.max(12, Math.min(208, 110 + Math.cos(angle) * radiusX)),
      y: Math.max(32, Math.min(390, 184 + Math.sin(angle) * radiusY)),
      size: 2 + (hash % 7),
      color: ["#121512", "#d6ad16", "#f07936", "#77812f"][hash % 4]!,
    };
  });
  const eventPositions = eventNodes.map((node, index) => {
    const point = stagePoints[node.stageIndex] ?? stagePoints[0]!;
    const angle = ((stableNumber(node.event.id) + index) % 360) * (Math.PI / 180);
    const radius = 24 + (stableNumber(node.operationId) % 32);
    const x = Math.max(12, Math.min(208, point.x + Math.cos(angle) * radius));
    const y = Math.max(32, Math.min(390, point.y + Math.sin(angle) * radius));
    return { node, x, y };
  });

  const target =
    typeof document !== "undefined"
      ? document.getElementById("sidebar-network")
      : null;
  const content = (
    <section
      className={`agent-network-card ${target ? "agent-network-sidebar" : ""}`}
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
            viewBox="0 0 220 420"
            role="img"
            aria-labelledby="agent-network-graphic-title agent-network-graphic-desc"
          >
            <title id="agent-network-graphic-title">研究执行脉络</title>
            <desc id="agent-network-graphic-desc">
              研究阶段和近期执行事件以中心聚合网络显示，选择事件节点可以查看完整记录。
            </desc>
            {ambientNodes.slice(0, 13).map((node, index) => (
              <line
                key={`ambient-edge-${index}`}
                className="agent-network-ambient-edge"
                x1="110"
                y1="184"
                x2={node.x}
                y2={node.y}
              />
            ))}
            {STAGES.map((stageItem, index) => {
              const point = stagePoints[index]!;
              return (
                <line
                  key={`stage-edge-${stageItem.id}`}
                  className={`agent-network-edge ${index < activeIndex ? "is-complete" : ""}`}
                  x1="110"
                  y1="184"
                  x2={point.x}
                  y2={point.y}
                />
              );
            })}
            {eventPositions.map(({ node, x, y }) => {
              const point = stagePoints[node.stageIndex] ?? stagePoints[0]!;
              return (
                <line
                  key={`event-edge-${node.event.id}`}
                  className={`agent-network-event-edge status-${node.status}`}
                  x1={point.x}
                  y1={point.y}
                  x2={x}
                  y2={y}
                />
              );
            })}
            {ambientNodes.map((node, index) => (
              <circle
                key={`ambient-${index}`}
                className="agent-network-ambient"
                cx={node.x}
                cy={node.y}
                r={node.size}
                fill={node.color}
                style={{ animationDelay: `${(index % 7) * -0.65}s` }}
              />
            ))}
            <circle className="agent-network-hub-ring" cx="110" cy="184" r="18" />
            <circle className="agent-network-hub" cx="110" cy="184" r="4" />
            {STAGES.map((stageItem, index) => {
              const point = stagePoints[index]!;
              const status: NetworkStatus =
                index < activeIndex
                  ? "completed"
                  : index === activeIndex
                    ? currentStatus
                    : "idle";
              return (
                <g key={stageItem.id} className={`agent-network-stage status-${status}`}>
                  <circle cx={point.x} cy={point.y} r={index === activeIndex ? 12 : 9} />
                  <text x={point.x} y={point.y + 4} textAnchor="middle">
                    {index + 1}
                  </text>
                  {index === activeIndex && (
                    <text className="agent-network-stage-label" x={point.x} y={point.y + 26} textAnchor="middle">
                      {stageItem.label}
                    </text>
                  )}
                  <title>{`${stageItem.label} · ${statusLabel(status)}`}</title>
                </g>
              );
            })}
            {eventPositions.map(({ node, x, y }) => {
              const labelOnLeft = x > 110;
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
                  <circle cx={x} cy={y} r={4 + (stableNumber(node.operationId) % 5)} />
                  <g className="agent-network-node-tag">
                    <rect x={labelOnLeft ? x - 92 : x + 8} y={y - 19} width="84" height="17" rx="3" />
                    <text x={labelOnLeft ? x - 86 : x + 14} y={y - 7}>
                      {node.label}
                    </text>
                  </g>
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
  return target ? createPortal(content, target) : content;
}
