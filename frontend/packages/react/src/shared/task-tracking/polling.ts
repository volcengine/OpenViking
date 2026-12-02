import { mergeTaskResponse, taskQueryError } from './response.js';
import { observePoll } from './monitoring.js';
import { isTaskTerminal, type TaskTrackerEntry } from './types.js';

export function createTaskPolling(
  entries: Map<string, TaskTrackerEntry>,
  publish: () => void,
  interval: number,
  concurrency: number,
) {
  let active = false;
  const running = new Set<AbortController>();
  // 宿主自己维护进度的任务（`host`）不轮询：状态由 `update` 推入，轮询只会拿到空结果。
  // Tasks whose progress the host owns (`host`) are not polled: their state arrives through
  // `update`, and polling them would only produce empty results.
  const canPoll = (entry: TaskTrackerEntry) =>
    !entry.request &&
    !entry.snapshot.origins.includes('host') &&
    !isTaskTerminal(entry.snapshot.status) &&
    (entry.snapshot.kind !== 'memory' ||
      entry.snapshot.queryError?.code !== 'not-found');
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    clearTimeout(timer);
    timer = undefined;
    if (!active || running.size >= concurrency) {
      return;
    }
    const next = [...entries.values()].filter(canPoll);
    if (next.length) {
      timer = setTimeout(
        tick,
        Math.max(0, Math.min(...next.map((e) => e.due)) - Date.now()),
      );
    }
  };
  const query = async (entry: TaskTrackerEntry) => {
    const request = new AbortController();
    entry.request = request;
    running.add(request);
    request.signal.addEventListener(
      'abort',
      () => {
        running.delete(request);
        schedule();
      },
      { once: true },
    );
    const current = () =>
      active &&
      !request.signal.aborted &&
      entries.get(entry.snapshot.key) === entry;
    const monitoring = observePoll(
      entry,
      entry.source.monitoring,
      entry.source.service,
      request.signal,
    );
    try {
      const result = await (
        monitoring?.service ?? entry.source.service
      ).getTask(entry.snapshot.id, request.signal);
      if (!current()) {
        return;
      }
      entry.snapshot = mergeTaskResponse(entry.snapshot, result);
      entry.failures = 0;
      monitoring?.success();
    } catch (error) {
      if (!current()) {
        return;
      }
      const queryError = taskQueryError(error);
      monitoring?.fail(error, queryError.code === 'invalid-response');
      entry.failures++;
      entry.snapshot = { ...entry.snapshot, queryError };
    } finally {
      monitoring?.cancel();
      running.delete(request);
      entry.request = undefined;
      if (current()) {
        entry.due =
          Date.now() + Math.min(30000, interval * 2 ** entry.failures);
        publish();
      }
      schedule();
    }
  };
  function tick() {
    timer = undefined;
    const due = [...entries.values()]
      .filter((entry) => canPoll(entry) && entry.due <= Date.now())
      .sort((a, b) => a.due - b.due);
    for (const entry of due) {
      if (running.size >= concurrency) {
        break;
      }
      void query(entry);
    }
    schedule();
  }
  return {
    schedule,
    start: () => {
      active = true;
      schedule();
      return () => {
        active = false;
        clearTimeout(timer);
        for (const entry of entries.values()) {
          entry.request?.abort();
        }
      };
    },
  };
}
