// GENERATED FROM examples/agent-hook-plugin/lib. DO NOT EDIT.
export function tokenCount(value: unknown): number | undefined;
export function estimateContextTokens(value: unknown): number;
export type ContextLimits = {
  contextWindow?: number;
  inputLimit?: number;
  outputTokens?: number;
};
export function remainingContextTokens(limits?: ContextLimits & { usedTokens?: number }): number | undefined;
export function fitContextBlocks(blocks: string[], availableTokens?: number): string[];
export function limitTaggedContext<T>(messages: T[], limits: ContextLimits): T[];
