import type {
  ArtifactSelection,
  ConversationMessage,
  ConversationState,
  MessagePriority,
  ModelAdapter,
  ModelProfile,
  PlanContent,
  ResearchBundle,
  ResearchDelivery,
  ResearchInput,
  ResearchPlan,
  ResearchTask,
  RuntimeStatus,
  StrategyVersion,
  UserQuestions,
} from "@consensus/contracts";

import {
  clearToken,
  isPagesDeployment,
  requestOptions,
  requestTarget,
  saveToken,
} from "./connection";
import type {
  ModelCatalog,
  ModelProviderSummary,
  ModelSelection,
} from "./modelTypes";

import type {
  ResearchFigure,
  ResearchState,
  ResearchToolSettings,
  ResearchToolSettingsInput,
} from "./researchTypes";

export interface CodexConnectorSummary {
  id: string;
  name: string;
  online: boolean;
  authenticated: boolean;
  models: { id: string; displayName?: string }[];
  lastSeenAt?: string | null;
  statusMessage?: string;
}
export interface CodexConnectorPairing {
  code: string;
  expiresAt: string;
}

export interface Account {
  id: string;
  username: string | null;
  legacy: boolean;
}
export interface Session {
  user?: Account | null;
  legacyAvailable?: boolean;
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

export async function apiFetch(
  path: string,
  options: RequestInit = {},
): Promise<Response> {
  const response = await fetch(requestTarget(path), requestOptions(options));
  if (!response.ok) {
    if (response.status === 401) clearToken();
    throw await responseError(response);
  }
  return response;
}

export async function request<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body && !headers.has("Content-Type"))
    headers.set("Content-Type", "application/json");
  const response = await apiFetch(path, { ...options, headers });
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

const post = <T>(path: string, data?: unknown) =>
  request<T>(path, {
    method: "POST",
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });

async function authenticate(
  action: "register" | "login" | "claim",
  username: string,
  password: string,
): Promise<void> {
  const data = await post<{ authenticated: boolean; token?: string }>(
    `/api/auth/${action}`,
    {
      username,
      password,
      ...(isPagesDeployment() ? { transport: "bearer" } : {}),
    },
  );
  if (isPagesDeployment()) {
    if (!data.token) throw new Error("研究服务需要更新后才能从此网页登录。");
    saveToken(data.token);
  }
}

export const api = {
  figure: (taskId: string, id: string) =>
    request<ResearchFigure>(
      `/api/research/${encodeURIComponent(taskId)}/figures/${encodeURIComponent(id)}`,
    ),
  figureImage: async (taskId: string, id: string) => {
    const response = await apiFetch(
      `/api/research/${encodeURIComponent(taskId)}/figures/${encodeURIComponent(id)}/image`,
    );
    if (!response.ok) throw await responseError(response);
    return response.blob();
  },
  toolSettings: () => request<ResearchToolSettings>("/api/tool-settings"),
  saveToolSettings: (input: ResearchToolSettingsInput) =>
    request<ResearchToolSettings>("/api/tool-settings", {
      method: "PUT",
      body: JSON.stringify(input),
    }),
  researchState: (id: string) =>
    request<ResearchState>(
      `/api/research/${encodeURIComponent(id)}/research-state`,
    ),
  session: () => request<Session>("/api/session"),
  register: (username: string, password: string) =>
    authenticate("register", username, password),
  login: (username: string, password: string) =>
    authenticate("login", username, password),
  claim: (username: string, password: string) =>
    authenticate("claim", username, password),
  logout: async () => {
    await post<unknown>("/api/auth/logout");
    clearToken();
  },
  runtime: () => request<RuntimeStatus>("/api/runtime"),
  runtimeLogin: () => post<Record<string, unknown>>("/api/runtime/login"),
  models: () => request<ModelCatalog>("/api/models"),
  codexConnectors: () =>
    request<{ connectors: CodexConnectorSummary[] }>("/api/codex-connector"),
  createCodexPairing: () =>
    post<CodexConnectorPairing>("/api/codex-connector/pairing"),
  revokeCodexConnector: (id: string) =>
    request<{ revoked: true }>(
      `/api/codex-connector/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    ),
  setDefaultModel: (defaultProviderId: string | null) =>
    request<{ defaultProviderId: string | null }>("/api/model-preferences", {
      method: "PUT",
      body: JSON.stringify({ defaultProviderId }),
    }),
  discoverModels: (input: {
    protocol: "openai_compatible" | "anthropic_messages";
    adapter?: ModelAdapter;
    baseUrl: string;
    fullUrl?: boolean;
    apiKey?: string;
    providerId?: string;
  }) =>
    post<{
      models: { id: string; name?: string; profile?: ModelProfile }[];
      error?: string;
      message?: string;
    }>("/api/model-providers/discover", input),
  modelProviders: () =>
    request<{ providers: ModelProviderSummary[] }>("/api/model-providers"),
  validateAndSaveModelProvider: (input: {
    name: string;
    protocol: "openai_compatible" | "anthropic_messages";
    baseUrl: string;
    modelId: string;
    displayName?: string;
    apiKey: string;
    fullUrl?: boolean;
    adapter?: ModelAdapter;
    profile?: ModelProfile;
  }) =>
    post<{ provider: ModelProviderSummary; test: { ok: boolean } }>(
      "/api/model-providers/validate-and-save",
      input,
    ),
  testModelProvider: (id: string) =>
    post<{ test: { ok: boolean } }>(
      `/api/model-providers/${encodeURIComponent(id)}/test`,
    ),
  updateModelProvider: (
    id: string,
    input: {
      enabled?: boolean;
      name?: string;
      protocol?: "openai_compatible" | "anthropic_messages";
      baseUrl?: string;
      fullUrl?: boolean;
      modelId?: string;
      displayName?: string;
      apiKey?: string;
      adapter?: ModelAdapter;
      profile?: ModelProfile;
    },
  ) =>
    request<{ provider: ModelProviderSummary }>(
      `/api/model-providers/${encodeURIComponent(id)}`,
      { method: "PATCH", body: JSON.stringify(input) },
    ),
  deleteModelProvider: (id: string) =>
    request<void>(`/api/model-providers/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  tasks: () => request<{ tasks: ResearchTask[] }>("/api/research"),
  create: (input: ResearchInput & { model?: ModelSelection }) =>
    post<{ task: ResearchTask }>("/api/research", input),
  followUp: (id: string, input: ResearchInput & { model?: ModelSelection }) =>
    post<{ task: ResearchTask }>(
      `/api/research/${encodeURIComponent(id)}/follow-up`,
      input,
    ),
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
  conversation: (id: string) =>
    request<ConversationState>(
      `/api/research/${encodeURIComponent(id)}/conversation`,
    ),
  event: (id: string, eventId: string) =>
    request<import("@consensus/contracts").ResearchEvent>(
      `/api/research/${encodeURIComponent(id)}/events/${encodeURIComponent(eventId)}`,
    ),
  sendMessage: (
    id: string,
    input: {
      id: string;
      message: string;
      priority: MessagePriority;
      selection?: ArtifactSelection;
      model?: ModelSelection;
    },
  ) =>
    post<{ message: ConversationMessage; accepted: true }>(
      `/api/research/${encodeURIComponent(id)}/messages`,
      input,
    ),
  updateMessage: (
    id: string,
    messageId: string,
    input: { priority?: MessagePriority; status?: "withdrawn" },
  ) =>
    request<{ message: ConversationMessage }>(
      `/api/research/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}`,
      { method: "PATCH", body: JSON.stringify(input) },
    ),
  answerQuestions: (
    id: string,
    questionId: string,
    input: { submissionId: string; answers: Record<string, string> },
  ) =>
    post<{ question: UserQuestions; accepted: true }>(
      `/api/research/${encodeURIComponent(id)}/questions/${encodeURIComponent(questionId)}/answers`,
      input,
    ),
  savePlan: (
    id: string,
    planId: string,
    version: number,
    content: PlanContent,
  ) =>
    request<{ plan: ResearchPlan }>(
      `/api/research/${encodeURIComponent(id)}/plans/${encodeURIComponent(planId)}`,
      { method: "PUT", body: JSON.stringify({ version, content }) },
    ),
  approvePlan: (id: string, planId: string, version: number) =>
    post<{ plan: ResearchPlan; accepted: true }>(
      `/api/research/${encodeURIComponent(id)}/plans/${encodeURIComponent(planId)}/approve`,
      { version },
    ),
  delivery: (id: string, deliveryId: string) =>
    request<ResearchDelivery>(
      `/api/research/${encodeURIComponent(id)}/deliveries/${encodeURIComponent(deliveryId)}`,
    ),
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
  const response = await apiFetch(
    `/api/research/${encodeURIComponent(id)}/export?format=${format}`,
  );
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
