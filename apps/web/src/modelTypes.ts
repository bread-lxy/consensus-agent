import type {
  ModelOption,
  ModelProviderPublic,
  ModelSelection,
} from "@consensus/contracts";

export type { ModelOption, ModelSelection } from "@consensus/contracts";
export type ModelProviderSummary = ModelProviderPublic;

export const autoModel: ModelSelection = { mode: "auto" };

export function modelKey(selection: ModelSelection): string {
  return selection.mode === "auto"
    ? "auto"
    : `${selection.source}:${selection.providerId}:${selection.modelId}`;
}

export function modelSelectionLabel(
  selection: ModelSelection,
  models: ModelOption[],
): string {
  if (selection.mode === "auto") return "Auto · 内置模型";
  const option = models.find(
    (item) =>
      item.providerId === selection.providerId &&
      item.modelId === selection.modelId,
  );
  return option?.displayName || selection.modelId;
}

