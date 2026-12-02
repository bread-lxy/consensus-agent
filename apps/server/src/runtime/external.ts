import type { LanguageModel, ModelMessage, ToolSet } from "ai";

/** A versioned author loop receives the same scoped tools and frozen model as the SDK loop. */
export interface ResearchLoopContext {
  model: LanguageModel;
  system: string;
  messages: ModelMessage[];
  tools: ToolSet;
  signal: AbortSignal;
  maxOutputTokens: number;
  maxSteps: number;
  checkpoint(messages: ModelMessage[]): Promise<void>;
}
export interface ResearchLoopResult {
  fullStream: AsyncIterable<unknown>;
  text: Promise<string>;
  finishReason: Promise<string>;
  responseMessages: Promise<ModelMessage[]>;
}
export type ResearchLoop = (
  context: ResearchLoopContext,
) => Promise<ResearchLoopResult>;
