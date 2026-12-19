export const BATCH_LIMIT: number;
export function sendSessionMessages(
  fetchJSON: (path: string, init?: any) => Promise<{ ok: boolean; status?: number; result?: any; error?: any }>,
  sessionId: string,
  payloads: Array<Record<string, any>>,
  opts?: {
    pendingDir?: string;
    enqueueOnRetryable?: boolean;
    /** Persist the messages without attempting delivery during startup replay. */
    queueOnly?: boolean;
    /** Queue timestamps must follow this previously observed backlog timestamp. */
    createdAfter?: number;
    onSent?: (count: number) => void | Promise<void>;
  },
): Promise<{
  sent: number;
  queued: number;
  enqueueFailed: number;
  failed: number;
  refused: number;
  status: number;
  retryable: boolean;
  usedBatch: boolean;
  lastError: any;
}>;
