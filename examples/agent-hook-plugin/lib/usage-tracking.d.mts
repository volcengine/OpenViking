export type UsageSource = { uri: string; text: string };
export type UsageState = { usageTurns?: Record<string, string[]>; usageRetainedTurns?: string[] };
export function usageTurnId(...parts: unknown[]): string;
export function deliveredUris(text: string, sources?: UsageSource[]): string[];
export function contextUsageSources(result?: { rendered?: string; digest?: string; entries?: any[]; stats?: Record<string, unknown> }): UsageSource[];
export function toolUsageSources(toolName: string, args?: Record<string, any>, output?: any): UsageSource[];
export function reportUsage(fetchJSON: (...args: any[]) => Promise<any>, cfg: any, options?: {
  uris?: string[]; turnId?: string; state?: UsageState; retainedTurns?: string[]; saveState?: (state: UsageState) => Promise<unknown>;
  log?: (event: string, details: Record<string, unknown>) => void; actorPeerId?: string;
}): Promise<void>;
