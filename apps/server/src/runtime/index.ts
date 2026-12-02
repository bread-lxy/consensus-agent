export { AnthropicRuntime } from "./anthropic.js";
export type {
  CodexRuntimeOptions,
  RuntimeEvent,
  RuntimeThread,
  ThreadOptions,
  TurnOptions,
  TurnResult,
} from "./codex.js";
export { CodexRuntime } from "./codex.js";
export type {
  AiSdkRuntimeOptions,
  ProviderRuntimeOptions,
} from "./provider.js";
export {
  AiSdkRuntime,
  ProviderRuntime,
} from "./provider.js";
export { RpcError, StdioRpcClient } from "./rpc.js";

/** Execution lifecycle shared by direct API and account-scoped Codex connectors. */
export type ResearchRuntime = Pick<
  import("./provider.js").AiSdkRuntime,
  | "start"
  | "stop"
  | "status"
  | "startThread"
  | "resumeThread"
  | "runTurn"
  | "review"
>;
