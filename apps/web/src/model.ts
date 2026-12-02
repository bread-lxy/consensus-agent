import type {
  ModelSelection,
  ResearchEvent,
  TaskStatus,
  WorkRun,
} from "@consensus/contracts";

export const statusLabels: Record<TaskStatus, string> = {
  queued: "等待开始",
  running: "研究中",
  waiting_user: "等待补充",
  waiting_provider: "等待服务恢复",
  interrupted: "已中断",
  completed: "已完成",
  completed_with_gaps: "已完成 · 存在缺口",
  failed: "运行失败",
  cancelled: "已取消",
};
export const busyStatuses = new Set<TaskStatus>(["queued", "running"]);
export const resumableStatuses = new Set<TaskStatus>([
  "waiting_user",
  "waiting_provider",
  "interrupted",
  "failed",
  "cancelled",
]);

const phaseLabels: Record<string, string> = {
  queued: "等待开始",
  planning: "制定研究计划",
  plan: "制定研究计划",
  sampling: "采集公开信息",
  collection: "采集公开信息",
  evidence: "整理证据",
  consensus: "构建共识",
  consensus_frozen: "已固定共识样本",
  hypotheses: "提出待验证判断",
  directed_research: "检索支持与相反证据",
  verification: "验证判断",
  review: "独立评审",
  assessment: "检查研究结果",
  revision: "修订研究",
  report: "生成报告",
  completed: "研究完成",
};
export const phaseLabel = (value: string) => phaseLabels[value] ?? value;
export const stanceLabels = {
  supports: "支持",
  opposes: "反对",
  uncertain: "未确定",
} as const;
export const hypothesisLabels = {
  candidate: "候选判断",
  supported: "已有支持",
  rejected: "已否定",
  pending: "等待验证",
  resolved: "已验证",
} as const;
export const strategyLabels = {
  active: "正在使用",
  candidate: "待评估",
  rejected: "未采用",
  retired: "历史版本",
} as const;

export function formatDate(
  value: string | null | undefined,
  time = false,
): string {
  if (!value) return "未标注";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    ...(time ? ({ hour: "2-digit", minute: "2-digit" } as const) : {}),
  }).format(date);
}
export function localDateTime(date = new Date()): string {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : "操作未能完成，请重试。";
}
export function researchInput(values: {
  question: string;
  title: string;
  asOf: string;
  language: "zh" | "en";
  model?: ModelSelection;
}) {
  const question = values.question.trim();
  if (question.length < 5) throw new Error("请用至少 5 个字符描述研究问题。");
  if (question.length > 12000)
    throw new Error("研究问题请控制在 12,000 个字符以内。");
  if (values.title.trim().length > 180)
    throw new Error("研究名称请控制在 180 个字符以内。");
  const date = values.asOf ? new Date(values.asOf) : null;
  if (date && Number.isNaN(date.getTime()))
    throw new Error("请填写有效的信息截止时间。");
  return {
    question,
    language: values.language,
    ...(values.model ? { model: values.model } : {}),
    ...(values.title.trim() ? { title: values.title.trim() } : {}),
    ...(date ? { asOf: date.toISOString() } : {}),
  };
}

export interface StreamDraft {
  text: string;
  itemId: string | null;
  messageId: string | null;
  runId: string | null;
  createdAt: string;
  finalized: boolean;
}
export interface StreamState {
  events: ResearchEvent[];
  drafts: Record<string, StreamDraft>;
  operations: Record<string, ResearchEvent>;
  cursor: string;
}
export const emptyStream = (): StreamState => ({
  events: [],
  drafts: {},
  operations: {},
  cursor: "",
});
const operationTypes = new Set([
  "phase",
  "tool",
  "assessment",
  "report.updated",
  "runtime",
]);
export function operationKey(event: ResearchEvent): string {
  return JSON.stringify([
    event.data.runId ?? null,
    event.data.operationId ?? event.data.itemId ?? event.id,
  ]);
}
function mergeOperation(
  previous: ResearchEvent | undefined,
  event: ResearchEvent,
): ResearchEvent {
  const startedAt =
    previous?.data.startedAt ??
    event.data.startedAt ??
    previous?.timestamp ??
    event.timestamp;
  return {
    ...event,
    timestamp: String(startedAt),
    data: {
      ...previous?.data,
      ...event.data,
      startedAt,
      updatedAt: event.data.updatedAt ?? event.timestamp,
    },
  };
}
export function projectOperations(
  events: ResearchEvent[],
  run?: WorkRun,
): ResearchEvent[] {
  const operations = new Map<string, ResearchEvent>();
  for (const event of events) {
    if (!operationTypes.has(event.type)) continue;
    if (
      run &&
      (event.data.runId
        ? event.data.runId !== run.id
        : event.timestamp < run.startedAt ||
          Boolean(run.endedAt && event.timestamp > run.endedAt))
    )
      continue;
    const key = operationKey(event);
    operations.set(key, mergeOperation(operations.get(key), event));
  }
  return [...operations.values()].sort((a, b) =>
    a.timestamp.localeCompare(b.timestamp),
  );
}
export function eventsWithOperations(state: StreamState): ResearchEvent[] {
  return [
    ...Object.values(state.operations),
    ...state.events.filter((event) => !operationTypes.has(event.type)),
  ].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}
export function operationStatus(
  event: ResearchEvent,
  runStatus?: WorkRun["status"],
): string {
  const status = String(event.data.status ?? "");
  if (
    runStatus &&
    runStatus !== "running" &&
    ["running", "inProgress"].includes(status)
  )
    return runStatus === "completed" ? "unconfirmed" : "interrupted";
  return status;
}
export function operationActivity(
  operations: ResearchEvent[],
  fallback: string,
): {
  description: string;
  currentOperation?: ResearchEvent;
} {
  const currentOperation = [...operations]
    .reverse()
    .find((event) =>
      ["running", "inProgress"].includes(String(event.data.status)),
    );
  if (currentOperation)
    return {
      description: `正在${eventSummary(currentOperation).label}`,
      currentOperation,
    };
  const latest = [...operations]
    .sort((a, b) =>
      String(b.data.updatedAt ?? b.timestamp).localeCompare(
        String(a.data.updatedAt ?? a.timestamp),
      ),
    )
    .find((event) => typeof event.data.status === "string");
  if (latest)
    return {
      description: `${eventSummary(latest).label}${latest.data.status === "completed" ? "已完成" : "已结束"}，等待助手继续回复。`,
    };
  return { description: fallback };
}
const stringValue = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;
export function reduceStream(
  state: StreamState,
  event: ResearchEvent,
): StreamState {
  const numericId = /^\d+$/.test(event.id) ? Number(event.id) : 0;
  if (
    (numericId && numericId <= Number(state.cursor)) ||
    (event.id && state.events.some((item) => item.id === event.id))
  )
    return state;
  let drafts = state.drafts;
  if (event.type === "agent.delta" && typeof event.data.text === "string") {
    const itemId = stringValue(event.data.itemId);
    const key = itemId ?? "current";
    const previous = drafts[key];
    drafts = {
      ...drafts,
      [key]: {
        text: (previous?.text ?? "") + event.data.text,
        itemId: itemId ?? previous?.itemId ?? null,
        messageId: previous?.messageId ?? null,
        runId: stringValue(event.data.runId) ?? previous?.runId ?? null,
        createdAt: previous?.createdAt ?? event.timestamp,
        finalized: false,
      },
    };
  }
  if (event.type === "message.assistant") {
    const itemId = stringValue(event.data.itemId);
    const messageId = stringValue(event.data.messageId);
    const key =
      itemId ??
      (messageId && drafts[messageId] ? messageId : undefined) ??
      Object.keys(drafts).find((candidate) => !drafts[candidate]?.finalized) ??
      "current";
    const previous = drafts[key];
    const text = stringValue(event.data.text) ?? previous?.text ?? "";
    if (text) {
      drafts = {
        ...drafts,
        [key]: {
          text,
          itemId: itemId ?? previous?.itemId ?? null,
          messageId: messageId ?? previous?.messageId ?? null,
          runId: stringValue(event.data.runId) ?? previous?.runId ?? null,
          createdAt: previous?.createdAt ?? event.timestamp,
          finalized: true,
        },
      };
    }
  }
  if (
    event.type === "status" &&
    [
      "completed",
      "completed_with_gaps",
      "failed",
      "cancelled",
      "interrupted",
      "waiting_provider",
      "waiting_user",
    ].includes(String(event.data.status))
  ) {
    // Keep a completed draft until the persisted message arrives. This makes
    // the streaming and saved states one continuous assistant bubble.
    drafts = Object.fromEntries(
      Object.entries(drafts).filter(([, draft]) => draft.finalized),
    );
  }
  const key = operationKey(event);
  return {
    // Raw deltas are bounded; operation state survives independently so a long
    // answer cannot erase already executed tools from the visible history.
    events: [...state.events, event].slice(-300),
    drafts,
    operations: operationTypes.has(event.type)
      ? {
          ...state.operations,
          [key]: mergeOperation(state.operations[key], event),
        }
      : state.operations,
    cursor: numericId ? event.id : state.cursor,
  };
}
export function visibleStreamDrafts(
  drafts: Record<string, StreamDraft>,
  messages: Array<{
    id: string;
    role: "user" | "assistant";
    content: string;
    itemId?: string | null;
    runId: string | null;
  }>,
): Array<[string, StreamDraft]> {
  return Object.entries(drafts).filter(
    ([, draft]) =>
      !messages.some(
        (message) =>
          message.role === "assistant" &&
          ((draft.messageId && message.id === draft.messageId) ||
            (draft.itemId && message.itemId === draft.itemId) ||
            (draft.finalized &&
              message.content === draft.text &&
              (!draft.runId || message.runId === draft.runId))),
      ),
  );
}
export function eventSummary(event: ResearchEvent): {
  label: string;
  detail: string;
} {
  const text = (key: string) =>
    typeof event.data[key] === "string" ? String(event.data[key]) : "";
  const value = (key: string) => event.data[key];
  const shortJson = (key: string) => {
    const item = value(key);
    if (item === undefined || item === null) return "";
    if (typeof item === "string") return item;
    try {
      const serialized = JSON.stringify(item);
      return serialized.length > 420
        ? serialized.slice(0, 420) + "…"
        : serialized;
    } catch {
      return "";
    }
  };
  switch (event.type) {
    case "message.user":
      return { label: "补充问题", detail: text("text") };
    case "message.assistant":
      return { label: "研究回复", detail: text("text") };
    case "agent.delta":
      return { label: "正在分析", detail: "" };
    case "phase":
      return { label: "研究阶段", detail: phaseLabel(text("phase")) };
    case "tool":
      return toolSummary(event, text, shortJson);
    case "assessment":
      return {
        label: "研究检查",
        detail:
          event.data.passed === true ? "本次检查通过" : "发现需要修订的内容",
      };
    case "status":
      return {
        label: "状态更新",
        detail:
          text("error") ||
          statusLabels[text("status") as TaskStatus] ||
          text("status"),
      };
    case "report.updated":
      return {
        label: "报告更新",
        detail:
          typeof event.data.revision === "number"
            ? `版本 ${event.data.revision}`
            : "",
      };
    case "runtime": {
      const method = text("method");
      const details =
        event.data.details && typeof event.data.details === "object"
          ? (event.data.details as Record<string, unknown>)
          : {};
      const detailText = (key: string) =>
        typeof details[key] === "string"
          ? String(details[key])
          : typeof event.data[key] === "string"
            ? String(event.data[key])
            : "";
      const command = detailText("command");
      const cwd = detailText("cwd");
      const reason = detailText("reason") || detailText("message");
      if (method === "runtime/requestApproval")
        return {
          label:
            details.autoApproved === true ? "命令已自动批准" : "命令等待审批",
          detail: [command && `命令：${command}`, cwd && `目录：${cwd}`, reason]
            .filter(Boolean)
            .join(" · "),
        };
      if (method === "runtime/requestDenied")
        return {
          label: "命令未获批准",
          detail: [command && `命令：${command}`, cwd && `目录：${cwd}`, reason]
            .filter(Boolean)
            .join(" · "),
        };
      return {
        label: method === "error" ? "运行时错误" : "运行时状态",
        detail: reason || method || "运行时事件",
      };
    }
    default:
      return {
        label: "研究记录",
        detail: text("message") || text("text") || event.type,
      };
  }
}

function toolSummary(
  event: ResearchEvent,
  text: (key: string) => string,
  shortJson: (key: string) => string,
): { label: string; detail: string } {
  const name = text("name") || text("type") || "未知工具";
  const tool = text("tool");
  const server = text("server");
  const status = text("status");
  const operation = tool || name;
  const labelByTool: Record<string, string> = {
    research_state: "读取研究状态",
    evidence_list: "读取已保存证据",
    source_fetch: "抓取并保存公开来源",
    source_date: "核对来源发布日期",
    criteria_freeze: "固定核查标准",
    claim_add: "记录公开主体观点",
    consensus_freeze: "固定共识样本",
    hypothesis_add: "登记待验证判断",
    hypothesis_resolve: "验证既有判断",
    report_save: "保存研究报告",
    research_assess: "运行研究质量检查",
    calculate: "执行财务计算",
    ask_user: "整理待确认问题",
    present_plan: "生成研究计划",
    deliver: "准备研究成果",
    webSearch: "检索公开资料",
    commandExecution: "运行命令",
  };
  const detailParts = [
    server && tool ? server + "." + tool : operation,
    text("query") && "查询：" + text("query"),
    text("action") && "动作：" + text("action"),
    text("url") && "来源：" + text("url"),
    text("command") && "命令：" + text("command"),
    text("cwd") && "目录：" + text("cwd"),
    status && statusLabel(status),
    typeof event.data.durationMs === "number" &&
      String(event.data.durationMs) + " 毫秒",
  ].filter(Boolean) as string[];
  const input = shortJson("input") || shortJson("arguments");
  if (input) detailParts.push("参数：" + input);
  const label = labelByTool[tool] || labelByTool[name] || "研究工具调用";
  return { label, detail: detailParts.join(" · ") };
}

function statusLabel(status: string): string {
  switch (status) {
    case "running":
    case "inProgress":
      return "进行中";
    case "completed":
      return "已完成";
    case "failed":
      return "失败";
    case "interrupted":
      return "已中断";
    case "declined":
      return "已拒绝";
    case "unconfirmed":
      return "工作已结束，操作结束记录缺失";
    default:
      return status;
  }
}
