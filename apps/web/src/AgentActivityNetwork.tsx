// biome-ignore-all lint/a11y/useSemanticElements: interactive SVG groups preserve the network layout.
import type {
  ConversationState,
  ResearchEvent,
  ResearchTask,
  WorkRun,
} from "@consensus/contracts";
import { ChevronDown, Circle, Radio, Sparkles } from "lucide-react";
import {
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useMemo,
  useState,
} from "react";
import { createPortal } from "react-dom";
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

type NetworkPoint = {
  x: number;
  y: number;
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

function seededUnit(value: number): number {
  const sample = Math.sin(value * 12.9898 + 78.233) * 43758.5453;
  return sample - Math.floor(sample);
}

function displacePoint(
  point: NetworkPoint,
  pointer: NetworkPoint | null,
  maxOffset: number,
  influenceRadius: number,
): NetworkPoint {
  if (!pointer) return point;
  const dx = point.x - pointer.x;
  const dy = point.y - pointer.y;
  const distance = Math.hypot(dx, dy);
  if (distance >= influenceRadius) return point;
  const influence = 1 - distance / influenceRadius;
  const directionX = distance === 0 ? 0 : dx / distance;
  const directionY = distance === 0 ? 0 : dy / distance;
  return {
    x: point.x + directionX * influence * maxOffset,
    y: point.y + directionY * influence * maxOffset,
  };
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
  const [selectedNode, setSelectedNode] = useState<string | null>(null);
  const [pointer, setPointer] = useState<NetworkPoint | null>(null);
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

  const stagePoints: NetworkPoint[] = [
    { x: 110, y: 72 },
    { x: 176, y: 132 },
    { x: 148, y: 258 },
    { x: 72, y: 258 },
    { x: 44, y: 132 },
  ];
  const ambientNodes = Array.from({ length: 18 }, (_, index) => {
    const seed = stableNumber(`ambient:${task.id}:${index}`);
    const ring = Math.floor(index / 6);
    const angle =
      seededUnit(stableNumber(`ambient-phase:${task.id}`)) * Math.PI * 2 +
      (index % 6) * (Math.PI / 3) +
      (seededUnit(seed + 1) - 0.5) * 0.22;
    const radiusX = 46 + ring * 25 + seededUnit(seed + 2) * 8;
    const radiusY = 48 + ring * 30 + seededUnit(seed + 3) * 8;
    return {
      x: 110 + Math.cos(angle) * radiusX,
      y: 184 + Math.sin(angle) * radiusY,
      size: 2 + Math.floor(seededUnit(seed + 4) * 7),
      color:
        ["#121512", "#d6ad16", "#f07936", "#77812f"][
          Math.floor(seededUnit(seed + 5) * 4)
        ] ?? "#121512",
    };
  });
  const eventPositions = eventNodes.map((node) => {
    const point = stagePoints[node.stageIndex] ?? stagePoints[0]!;
    const sameStage = eventNodes.filter(
      (candidate) => candidate.stageIndex === node.stageIndex,
    );
    const slot = sameStage.findIndex(
      (candidate) => candidate.event.id === node.event.id,
    );
    const direction = Math.atan2(point.y - 184, point.x - 110);
    const spread =
      sameStage.length > 1
        ? Math.min(0.9, Math.PI / (sameStage.length + 1))
        : 0;
    const angle = direction + (slot - (sameStage.length - 1) / 2) * spread;
    const radius =
      34 + Math.floor(slot / 3) * 20 + (stableNumber(node.operationId) % 7);
    const x = point.x + Math.cos(angle) * radius;
    const y = point.y + Math.sin(angle) * radius;
    return { node, x, y };
  });
  const displayAmbientNodes = ambientNodes.map((node) => ({
    ...node,
    ...displacePoint(node, pointer, 10, 108),
  }));
  const displayStagePoints = stagePoints.map((point) =>
    displacePoint(point, pointer, 5, 120),
  );
  const displayEventPositions = eventPositions.map(({ node, x, y }) => ({
    node,
    ...displacePoint({ x, y }, pointer, 9, 120),
  }));

  const handlePointerMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    setPointer({
      x: ((event.clientX - rect.left) / rect.width) * 220,
      y: ((event.clientY - rect.top) / rect.height) * 420,
    });
  };

  const handleSvgClick = (event: ReactMouseEvent<SVGSVGElement>) => {
    const target = event.target as Element;
    const eventTarget = target.closest(".agent-network-event");
    if (eventTarget) {
      const eventId = eventTarget.getAttribute("data-event-id");
      if (eventId) onOpenEvent(eventId);
      return;
    }
    if (target.closest(".agent-network-ambient-node, .agent-network-stage")) {
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    const point = {
      x: ((event.clientX - rect.left) / rect.width) * 220,
      y: ((event.clientY - rect.top) / rect.height) * 420,
    };
    const nearestEvent = displayEventPositions
      .map((item) => ({
        ...item,
        distance: Math.hypot(item.x - point.x, item.y - point.y),
      }))
      .sort((left, right) => left.distance - right.distance)[0];
    if (nearestEvent && nearestEvent.distance <= 18) {
      setSelectedNode(`event-${nearestEvent.node.event.id}`);
      onOpenEvent(nearestEvent.node.event.id);
      return;
    }
    const nearestAmbient = displayAmbientNodes
      .map((item, index) => ({
        index,
        distance: Math.hypot(item.x - point.x, item.y - point.y),
      }))
      .sort((left, right) => left.distance - right.distance)[0];
    if (nearestAmbient && nearestAmbient.distance <= 16) {
      setSelectedNode(`ambient-${nearestAmbient.index}`);
    }
  };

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
            className={pointer ? "is-pointer-active" : undefined}
            viewBox="0 0 220 420"
            role="img"
            aria-labelledby="agent-network-graphic-title agent-network-graphic-desc"
            onPointerMove={handlePointerMove}
            onPointerLeave={() => setPointer(null)}
            onClick={handleSvgClick}
          >
            <title id="agent-network-graphic-title">研究执行脉络</title>
            <desc id="agent-network-graphic-desc">
              研究阶段和近期执行事件以中心聚合网络显示，选择事件节点可以查看完整记录。
            </desc>
            {displayAmbientNodes.slice(0, 13).map((node, index) => (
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
              const point = displayStagePoints[index]!;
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
            {displayEventPositions.map(({ node, x, y }) => {
              const point =
                displayStagePoints[node.stageIndex] ?? displayStagePoints[0]!;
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
            {displayAmbientNodes.map((node, index) => (
              <g
                key={`ambient-${index}`}
                className={`agent-network-ambient-node ${selectedNode === `ambient-${index}` ? "is-selected" : ""}`}
                // biome-ignore lint/a11y/useSemanticElements: SVG groups preserve the network layout while exposing keyboard activation.
                role="button"
                tabIndex={0}
                aria-label={`研究网络节点 ${index + 1}，点击聚焦`}
                onPointerDown={(event) => {
                  event.stopPropagation();
                  setSelectedNode(`ambient-${index}`);
                }}
                onClick={() => setSelectedNode(`ambient-${index}`)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    setSelectedNode(`ambient-${index}`);
                  }
                }}
              >
                <circle
                  className="agent-network-ambient"
                  cx={node.x}
                  cy={node.y}
                  r={node.size}
                  fill={node.color}
                  style={{ animationDelay: `${(index % 7) * -0.65}s` }}
                  onPointerDown={(event) => {
                    event.stopPropagation();
                    setSelectedNode(`ambient-${index}`);
                  }}
                  onClick={(event) => {
                    event.stopPropagation();
                    setSelectedNode(`ambient-${index}`);
                  }}
                />
                <g className="agent-network-node-tag agent-network-ambient-tag">
                  <rect
                    x={node.x > 110 ? node.x - 78 : node.x + 8}
                    y={node.y - 18}
                    width="70"
                    height="16"
                    rx="3"
                  />
                  <text
                    x={node.x > 110 ? node.x - 72 : node.x + 14}
                    y={node.y - 7}
                  >
                    研究节点 {index + 1}
                  </text>
                </g>
                <title>研究网络节点 · 点击聚焦</title>
              </g>
            ))}
            <circle
              className="agent-network-hub-ring"
              cx="110"
              cy="184"
              r="18"
            />
            <circle className="agent-network-hub" cx="110" cy="184" r="4" />
            {STAGES.map((stageItem, index) => {
              const point = displayStagePoints[index]!;
              const status: NetworkStatus =
                index < activeIndex
                  ? "completed"
                  : index === activeIndex
                    ? currentStatus
                    : "idle";
              return (
                <g
                  key={stageItem.id}
                  className={`agent-network-stage status-${status} ${selectedNode === `stage-${index}` ? "is-selected" : ""}`}
                  // biome-ignore lint/a11y/useSemanticElements: SVG groups preserve the network layout while exposing keyboard activation.
                  role="button"
                  tabIndex={0}
                  aria-label={`${stageItem.label}，${statusLabel(status)}。点击聚焦`}
                  onPointerDown={(event) => {
                    event.stopPropagation();
                    setSelectedNode(`stage-${index}`);
                  }}
                  onClick={() => setSelectedNode(`stage-${index}`)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      setSelectedNode(`stage-${index}`);
                    }
                  }}
                >
                  <circle
                    cx={point.x}
                    cy={point.y}
                    r={index === activeIndex ? 12 : 9}
                    onPointerDown={(event) => {
                      event.stopPropagation();
                      setSelectedNode(`stage-${index}`);
                    }}
                    onClick={(event) => {
                      event.stopPropagation();
                      setSelectedNode(`stage-${index}`);
                    }}
                  />
                  <text x={point.x} y={point.y + 4} textAnchor="middle">
                    {index + 1}
                  </text>
                  {(index === activeIndex ||
                    selectedNode === `stage-${index}`) && (
                    <text
                      className="agent-network-stage-label"
                      x={point.x}
                      y={point.y + 26}
                      textAnchor="middle"
                    >
                      {stageItem.label}
                    </text>
                  )}
                  <title>{`${stageItem.label} · ${statusLabel(status)}`}</title>
                </g>
              );
            })}
            {displayEventPositions.map(({ node, x, y }) => {
              const labelOnLeft = x > 110;
              return (
                <g
                  key={node.event.id}
                  className={`agent-network-event status-${node.status}`}
                  data-event-id={node.event.id}
                  // biome-ignore lint/a11y/useSemanticElements: SVG groups preserve the network layout while exposing keyboard activation.
                  role="button"
                  tabIndex={0}
                  aria-label={`${node.label}，${statusLabel(node.status)}。点击查看详细事件`}
                  onPointerDown={(event) => {
                    event.stopPropagation();
                    event.currentTarget.setPointerCapture?.(event.pointerId);
                    setSelectedNode(`event-${node.event.id}`);
                    onOpenEvent(node.event.id);
                  }}
                  onClick={() => {
                    setSelectedNode(`event-${node.event.id}`);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      setSelectedNode(`event-${node.event.id}`);
                      onOpenEvent(node.event.id);
                    }
                  }}
                >
                  <circle
                    cx={x}
                    cy={y}
                    r={4 + (stableNumber(node.operationId) % 5)}
                    onPointerDown={(event) => {
                      event.stopPropagation();
                      event.currentTarget.setPointerCapture?.(event.pointerId);
                      setSelectedNode(`event-${node.event.id}`);
                      onOpenEvent(node.event.id);
                    }}
                    onClick={(event) => {
                      event.stopPropagation();
                      setSelectedNode(`event-${node.event.id}`);
                    }}
                  />
                  <g className="agent-network-node-tag">
                    <rect
                      x={labelOnLeft ? x - 92 : x + 8}
                      y={y - 19}
                      width="84"
                      height="17"
                      rx="3"
                    />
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
