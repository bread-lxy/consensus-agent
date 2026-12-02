import type {
  ModelOption,
  ModelProviderPublic,
  ModelSelection,
  ResearchTask,
} from "@consensus/contracts";

export type { ModelOption, ModelSelection } from "@consensus/contracts";
export type ModelProviderSummary = ModelProviderPublic;
export type TaskModelBinding = NonNullable<ResearchTask["modelBinding"]>;

export function modelSourceLabel(source: TaskModelBinding["source"]): string {
  return source === "custom"
    ? "账户 API"
    : source === "codex"
      ? "当前账号 Codex CLI"
      : source === "trial"
        ? "平台免费体验"
        : "平台模型";
}

export interface AutoModelStatus {
  available: boolean;
  providerId?: string;
  modelId?: string;
  displayName?: string;
  source: "custom" | "trial" | "none";
  message: string;
  resetAt?: string;
  remainingRequests?: number;
}

export interface ModelCatalog {
  models: ModelOption[];
  providers?: ModelProviderSummary[];
  defaultProviderId?: string | null;
  auto?: AutoModelStatus;
}

export const autoModel: ModelSelection = { mode: "auto" };

export function modelKey(selection: ModelSelection): string {
  return selection.mode === "auto"
    ? "auto"
    : `${selection.source}:${selection.providerId}:${selection.modelId}`;
}

export function modelSelectionLabel(
  selection: ModelSelection,
  models: ModelOption[],
  auto?: AutoModelStatus,
): string {
  if (selection.mode === "auto")
    return `Auto · ${auto?.displayName || auto?.modelId || "自动选择"}`;
  const option = models.find(
    (item) =>
      item.providerId === selection.providerId &&
      item.modelId === selection.modelId,
  );
  return option?.displayName || selection.modelId;
}
