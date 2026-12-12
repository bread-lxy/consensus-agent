import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { WorkspaceAccess } from "./shared.js";

/** execute 抛出异常后，Pi 仍派发 tool_result；这里只补充 Web 所需的结构化状态。 */
export function calculationResults(workspace: WorkspaceAccess): ExtensionFactory {
  return pi => {
    pi.on("tool_result", (event, ctx) => {
      if (event.toolName !== "run_python") return;
      const calculation = workspace(ctx).takeCallSummary(event.toolCallId);
      if (!calculation) return;
      const details = event.details && typeof event.details === "object" ? event.details : {};
      return { details: { ...details, calculation } };
    });
  };
}
