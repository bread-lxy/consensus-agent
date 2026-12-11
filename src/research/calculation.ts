export interface OutputState {
  name: string;
  status: "pending" | "saved" | "failed" | "cancelled";
  material_id?: string;
  reason?: string;
}
export interface CalculationRecord {
  toolCallId: string;
  code: string;
  inputs: string[];
  execution: "running" | "succeeded" | "failed" | "cancelled";
  logs: string;
  error?: string;
  files: OutputState[];
  cleanup: "pending" | "not_created" | "delete_accepted" | "failed" | "unconfirmed";
  cleanupError?: string;
  finished: boolean;
}
export function fileStatus(files: OutputState[]) {
  if (!files.length) return "not_requested";
  const saved = files.filter(file => file.status === "saved").length;
  return saved === files.length ? "all_saved" : saved ? "partially_saved" : "none_saved";
}
