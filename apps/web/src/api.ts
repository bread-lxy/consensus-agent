import type {
  ResearchBundle,
  ResearchInput,
  ResearchTask,
  RuntimeStatus,
  StrategyVersion,
} from "@consensus/contracts";

export interface Session {
  authenticated: boolean;
  setupRequired: boolean;
}
export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
  createdAt: string;
}
export type ExportFormat = "markdown" | "json" | "csv" | "pdf";

export interface StrategyEvaluationRun {
  id: string;
  candidateStrategyId: string;
  baselineStrategyId: string;
  tasksetVersion: string;
  evaluatorVersion: string;
  generationModel: string;
  reviewerModel: string;
  startedAt: string;
  completedAt: string | null;
  budget: { maxToolCalls: number; maxTokens: number; maxRevisions: number };
  pairs: {
    definitionId: string;
    split: "dev" | "heldout";
    baselineTaskId: string;
    candidateTaskId: string;
  }[];
  candidateInstructionsHash: string;
  baselineInstructionsHash: string;
  tasksetHash: string;
  optimizerSawHoldout: boolean;
}
export interface EvaluationSplit {
  pairs: number;
  baselineMean: number | null;
  candidateMean: number | null;
  meanGain: number | null;
  dimensionGains: Record<string, number>;
}
export interface EvaluationInspection {
  run: StrategyEvaluationRun;
  statuses: { id: string; status: string }[];
  eligibility: {
    eligible: boolean;
    reasons: string[];
    summary: {
      tasksetVersion: string;
      expectedPairs: number;
      validatedPairs: number;
      dev: EvaluationSplit;
      heldout: EvaluationSplit;
      interpretation: string;
    };
  };
}

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

async function responseError(response: Response): Promise<ApiError> {
  const body: unknown = await response.json().catch(() => null);
  let message =
    response.status === 401
      ? "登录已过期，请重新登录。"
      : "请求未能完成，请稍后重试。";
  if (body && typeof body === "object") {
    const detail = body as Record<string, unknown>;
    if (typeof detail.message === "string") message = detail.message;
    else if (typeof detail.error === "string") message = detail.error;
  }
  return new ApiError(message, response.status);
}

export async function request<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const response = await fetch(path, {
    ...options,
    credentials: "same-origin",
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...options.headers,
    },
  });
  if (!response.ok) throw await responseError(response);
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

const post = <T>(path: string, data?: unknown) =>
  request<T>(path, {
    method: "POST",
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });

export const api = {
  session: () => request<Session>("/api/session"),
  setup: (password: string) => post<unknown>("/api/auth/setup", { password }),
  login: (password: string) => post<unknown>("/api/auth/login", { password }),
  logout: () => post<unknown>("/api/auth/logout"),
  runtime: () => request<RuntimeStatus>("/api/runtime"),
  runtimeLogin: () => post<Record<string, unknown>>("/api/runtime/login"),
  tasks: () => request<{ tasks: ResearchTask[] }>("/api/research"),
  create: (input: ResearchInput) =>
    post<{ task: ResearchTask }>("/api/research", input),
  bundle: (id: string) =>
    request<ResearchBundle>(`/api/research/${encodeURIComponent(id)}`),
  evidence: (id: string, evidenceId: string) =>
    request<import("@consensus/contracts").Evidence>(
      `/api/research/${encodeURIComponent(id)}/evidence/${encodeURIComponent(evidenceId)}`,
    ),
  messages: (id: string) =>
    request<{ messages: ChatMessage[] }>(
      `/api/research/${encodeURIComponent(id)}/messages`,
    ),
  sendMessage: (id: string, message: string) =>
    post<unknown>(`/api/research/${encodeURIComponent(id)}/messages`, {
      message,
    }),
  cancel: (id: string) =>
    post<unknown>(`/api/research/${encodeURIComponent(id)}/cancel`),
  resume: (id: string) =>
    post<unknown>(`/api/research/${encodeURIComponent(id)}/resume`),
  strategies: () =>
    request<{ strategies: StrategyVersion[] }>("/api/strategies"),
  propose: (rationale: string) =>
    post<unknown>("/api/strategies/propose", { rationale }),
  strategyRuns: (id: string) =>
    request<{ runs: StrategyEvaluationRun[] }>(
      `/api/strategies/${encodeURIComponent(id)}/evaluations`,
    ),
  evaluateStrategy: (id: string) =>
    post<{ run: StrategyEvaluationRun }>(
      `/api/strategies/${encodeURIComponent(id)}/evaluate`,
    ),
  evaluation: (id: string) =>
    request<EvaluationInspection>(`/api/evaluations/${encodeURIComponent(id)}`),
  activateStrategy: (id: string, runId: string) =>
    post<{ strategy: StrategyVersion }>(
      `/api/strategies/${encodeURIComponent(id)}/activate`,
      { runId },
    ),
};

export async function downloadExport(
  id: string,
  format: ExportFormat,
  title: string,
): Promise<void> {
  const response = await fetch(
    `/api/research/${encodeURIComponent(id)}/export?format=${format}`,
    { credentials: "same-origin" },
  );
  if (!response.ok) throw await responseError(response);
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  const extension = format === "markdown" ? "md" : format;
  anchor.download = `${
    title
      .replace(/[<>:"/\\|?*]/g, "_")
      .replace(/\p{Cc}/gu, "_")
      .slice(0, 100) || "研究报告"
  }.${extension}`;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
