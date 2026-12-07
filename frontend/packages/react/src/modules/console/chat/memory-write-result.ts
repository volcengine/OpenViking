const sessionCommitPath = /^\/api\/v1\/sessions\/[^/]+\/commit(?:$|[/?])/;
const failureStatuses = new Set([
  'failed',
  'error',
  'cancelled',
  'canceled',
  'rejected',
  'skipped',
]);
const pendingStatuses = new Set([
  'accepted',
  'pending',
  'running',
  'cancelling',
]);

interface MemoryWriteInput {
  name?: string;
  path?: string;
  output?: unknown;
  content?: unknown;
  isError?: boolean;
  resultStatus?: string;
}

function readPayload(input: unknown, depth = 0): unknown[] {
  if (depth > 6 || input === null || input === undefined) {
    return [];
  }
  if (typeof input === 'string') {
    try {
      return readPayload(JSON.parse(input), depth + 1);
    } catch {
      return [input];
    }
  }
  if (Array.isArray(input)) {
    return input.flatMap((entry: unknown) => readPayload(entry, depth + 1));
  }
  if (typeof input !== 'object') {
    return [];
  }
  const data = input as Record<string, unknown>;
  return [
    data,
    ...['result', 'structuredContent', 'content', 'json', 'text'].flatMap(
      (key) => readPayload(data[key], depth + 1),
    ),
  ];
}

const records = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object';

const statusOf = (value: unknown) =>
  typeof value === 'string' ? value.toLowerCase() : '';

/** Use the tool contract rather than interpreting URI-shaped strings in error messages. */
export function readVikingBotMemoryWriteResult({
  name = '',
  path = '',
  output,
  content,
  isError,
  resultStatus,
}: MemoryWriteInput): {
  written: boolean;
  failed?: boolean;
  taskId?: string;
  completedTaskId?: string;
} {
  const status = statusOf(resultStatus);
  if (name !== 'session_commit' && !sessionCommitPath.test(path)) {
    return { written: false };
  }

  const payload = readPayload([output, content]);
  const envelopes = payload.filter(records);
  if (
    isError ||
    failureStatuses.has(status) ||
    envelopes.some(
      (data) =>
        data.ok === false ||
        data.isError === true ||
        data.is_error === true ||
        failureStatuses.has(statusOf(data.task_status ?? data.status)),
    )
  ) {
    return { written: false, failed: true };
  }

  const task = envelopes.find(
    (data) => typeof data.task_id === 'string' && data.task_id.trim(),
  );
  const taskId = typeof task?.task_id === 'string' ? task.task_id : undefined;
  const taskStatus = statusOf(task?.task_status ?? task?.status);
  const pending =
    pendingStatuses.has(status) ||
    envelopes.some((data) =>
      pendingStatuses.has(statusOf(data.task_status ?? data.status)),
    );
  const completed =
    taskStatus === 'completed' ||
    (!pending &&
      (status === 'completed' ||
        envelopes.some(
          (data) => statusOf(data.task_status ?? data.status) === 'completed',
        )));
  if (!completed && (pending || taskId)) {
    return { written: false, taskId };
  }

  return {
    written: completed,
    ...(completed && taskId && { completedTaskId: taskId }),
  };
}
