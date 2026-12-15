const memoryWriteName =
  /(?:^|[_.-])(?:remember|memory[_-]?write|write[_-]?memory)$/i;
const memoryWritePath = /\/api\/v1\/memor(?:y|ies)(?::|\/)remember(?:$|[/?])/i;
const sessionCommitName =
  /(?:^|[_.-])(?:session[_ -]commit|memory[_ -]commit)$/i;
const sessionCommitPath = /\/api\/v1\/sessions\/[^/]+(?:\/|:)commit(?:$|[/?])/i;
const memoryUriPattern = /^viking:\/\/user\/[^\s"'<>]+?\/memories(?:\/|$)/i;
const memoryWriteConfirmation =
  /^Stored \d+ message\(s\) and committed for memory extraction\.?$/i;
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
const terminalStatuses = new Set([
  'completed',
  'completed_after_retry_observation',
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
  memoryUri?: string;
} {
  const remember = memoryWriteName.test(name) || memoryWritePath.test(path);
  const commit = sessionCommitName.test(name) || sessionCommitPath.test(path);
  const status = statusOf(resultStatus);
  if (!remember && !commit) {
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
    terminalStatuses.has(taskStatus) ||
    (!pending &&
      (terminalStatuses.has(status) ||
        envelopes.some((data) =>
          terminalStatuses.has(statusOf(data.task_status ?? data.status)),
        )));
  if (!completed && (pending || taskId)) {
    return { written: false, taskId };
  }

  const memoryUri = envelopes
    .flatMap((data) => [data.extracted_memory_uri, data.memory_uri])
    .find(
      (uri): uri is string =>
        typeof uri === 'string' && memoryUriPattern.test(uri),
    );
  const legacyRemember =
    remember &&
    payload.some(
      (value) =>
        typeof value === 'string' && memoryWriteConfirmation.test(value.trim()),
    );
  const wroteMemory =
    remember &&
    envelopes.some(
      (data) =>
        typeof data.memory_write === 'number' &&
        Number.isFinite(data.memory_write) &&
        data.memory_write > 0,
    );
  return {
    written: Boolean(memoryUri || completed || legacyRemember || wroteMemory),
    memoryUri,
    ...(completed && taskId && { completedTaskId: taskId }),
  };
}

export function isVikingBotMemoryWriteResult(input: MemoryWriteInput) {
  return readVikingBotMemoryWriteResult(input).written;
}
