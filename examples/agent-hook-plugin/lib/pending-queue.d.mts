export type QueueOptions = { pendingDir?: string };
export type PendingMetadata = {
  type?: string;
  sessionId?: string;
  createdAt?: number;
  retries?: number;
  dedupKey?: string;
};
export function lookupPendingMetadata(options?: QueueOptions): Promise<Array<{ filename: string; entry: PendingMetadata }>>;
export function enqueue(type: string, sessionId: string, payload: Record<string, any>, options?: QueueOptions & { createdAt?: number }): Promise<{ ok: boolean; path?: string; error?: string }>;
export function listPending(options?: QueueOptions): Promise<Array<{ filename: string; entry: Record<string, any> }>>;
export function replayPending(
  fetchJSON: (path: string, init?: any) => Promise<{ ok: boolean; status?: number; result?: any; error?: any }>,
  log: (stage: string, data?: any) => void,
  options?: QueueOptions & { consumeRetries?: boolean; limit?: number; sessionId?: string },
): Promise<{ replayed: number; failed: number; skipped: number; deferred: number }>;
export function drainSessionPending(
  fetchJSON: (path: string, init?: any) => Promise<{ ok: boolean; status?: number; result?: any; error?: any }>,
  sessionId: string,
  log?: (stage: string, data?: any) => void,
  options?: QueueOptions,
): Promise<Array<{ filename: string; entry: Record<string, any> }>>;
export function claimForReplay(filename: string, options?: QueueOptions): Promise<string | null>;
export function dequeue(filename: string, options?: QueueOptions): Promise<boolean>;
export function incrementRetry(filename: string, entry: Record<string, any>, options?: QueueOptions): Promise<boolean>;
export function cleanStale(options?: QueueOptions): Promise<number>;
export function hasPendingWrites(sessionId: string, options?: QueueOptions): Promise<boolean>;
export function enqueueCommitAfterWrites(
  sessionId: string,
  payload?: Record<string, any>,
  options?: QueueOptions,
): Promise<{ ok: boolean; path?: string; error?: string }>;
export function deferCommitBehindPendingWrites(
  fetchJSON: (path: string, init?: any) => Promise<{ ok: boolean; status?: number; result?: any; error?: any }>,
  sessionId: string,
  payload?: Record<string, any>,
  log?: (stage: string, data?: any) => void,
  options?: QueueOptions,
): Promise<{ ok: boolean; path?: string; error?: string } | null>;
export function commitSession(
  fetchJSON: (path: string, init?: any) => Promise<{ ok: boolean; status?: number; result?: any; error?: any }>,
  sessionId: string,
  body?: Record<string, any>,
  options?: QueueOptions & { queue?: boolean; log?: (stage: string, data?: any) => void },
): Promise<{
  ok: boolean;
  status?: number;
  result?: any;
  error?: any;
  deferred?: boolean;
  pendingQueued?: boolean;
  pendingEnqueueFailed?: boolean;
}>;
