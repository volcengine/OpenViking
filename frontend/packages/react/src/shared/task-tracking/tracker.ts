import { createTaskPolling } from './polling.js';
import { normalizeTaskUri } from './resource-uri.js';
import { retainTaskMonitoring } from './monitoring.js';
import type { MonitoringBinding } from '../monitoring/binding.js';
import type { MonitoringSpan } from '../monitoring/trace/span.js';
import {
  isTaskTerminal,
  type TaskReference,
  type TaskOrigin,
  type TaskService,
  type TaskSnapshot,
  type TaskSource,
  type TrackedTask,
  type TaskTrackerEntry,
} from './types.js';

/** One owner, one wake-up timer; sources partition endpoints and identities. */
export function createTaskTracker({ interval = 3000, concurrency = 4 } = {}) {
  const entries = new Map<string, TaskTrackerEntry>();
  const sources: TaskSource[] = [];
  const listeners = new Set<() => void>();
  let snapshot: readonly TrackedTask[] = [];
  const publish = () => {
    snapshot = [...entries.values()].map((entry) => entry.snapshot);
    listeners.forEach((listener) => listener());
  };
  const { schedule, start } = createTaskPolling(
    entries,
    publish,
    interval,
    concurrency,
  );
  return {
    // eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- React receives this as a standalone callback.
    subscribe(this: void, listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    source(
      identity: readonly unknown[],
      service: TaskService,
      monitoring?: MonitoringBinding,
    ): TaskSource {
      let source = sources.find(
        (item) =>
          item.identity.length === identity.length &&
          item.identity.every((value, i) => Object.is(value, identity[i])),
      );
      if (!source) {
        source = {
          key: `source-${sources.length}`,
          identity,
          service,
          owners: 0,
          monitoring,
        };
        sources.push(source);
      }
      return source;
    },
    retain(source: TaskSource) {
      source.owners++;
      return () => {
        if (--source.owners) {
          return;
        }
        for (const [key, entry] of entries) {
          if (entry.source !== source) {
            continue;
          }
          entry.request?.abort();
          entry.monitoringRelease?.();
          entries.delete(key);
        }
        publish();
        schedule();
      };
    },
    track(
      reference: TaskReference,
      source: TaskSource,
      monitoringOrigin?: MonitoringSpan,
      taskOrigin: TaskOrigin = 'tool',
      owner?: object,
    ) {
      const key = `${source.key}:${reference.id}`;
      if (!reference.id.trim()) {
        return key;
      }
      const existing = entries.get(key);
      if (!existing) {
        const { uri: submittedUri, ...task } = reference;
        const uri = normalizeTaskUri(submittedUri);
        const entry: TaskTrackerEntry = {
          source,
          owners: owner ? new Set([owner]) : undefined,
          observedAtStart:
            !!source.monitoring?.active() &&
            !!source.monitoring.controller.options,
          snapshot: {
            ...task,
            key,
            ...(uri && { uri }),
            origins: [taskOrigin],
          },
          due: Date.now(),
          failures: 0,
        };
        retainTaskMonitoring(entry, source.monitoring, monitoringOrigin);
        entries.set(key, entry);
        publish();
        schedule();
      } else {
        if (owner) {
          existing.owners?.add(owner);
        } else {
          existing.owners = undefined;
        }
        if (!existing.snapshot.origins.includes(taskOrigin)) {
          existing.snapshot = {
            ...existing.snapshot,
            origins: [...existing.snapshot.origins, taskOrigin],
          };
          publish();
        }
      }
      return key;
    },
    /**
     * 用宿主算好的快照更新一条任务。用于进度在宿主侧维护、不走轮询的任务（例如批量上传），
     * 让它们和轮询任务共用同一套通知渲染与去重。终态不会被后到的非终态覆盖。
     *
     * Updates one task with a snapshot the host computed. For tasks whose progress the host
     * owns and which are not polled, such as batch uploads, so they share the notice
     * rendering and de-duplication with polled tasks. A late non-terminal snapshot never
     * overwrites a terminal one.
     */
    update(key: string, snapshot: Partial<TaskSnapshot>) {
      const entry = entries.get(key);
      if (!entry) {
        return;
      }
      if (
        isTaskTerminal(entry.snapshot.status) &&
        !isTaskTerminal(snapshot.status)
      ) {
        return;
      }
      entry.snapshot = {
        ...entry.snapshot,
        ...snapshot,
        key,
        origins: entry.snapshot.origins,
      };
      entry.failures = 0;
      publish();
    },
    /** 移除一条已登记的任务，例如宿主不再提供它。 Removes one tracked task, e.g. when the host stops listing it. */
    untrack(key: string, owner?: object) {
      const entry = entries.get(key);
      if (!entry) {
        return;
      }
      if (owner) {
        if (!entry.owners?.delete(owner) || entry.owners.size) {
          return;
        }
      }
      entry.request?.abort();
      entry.monitoringRelease?.();
      entries.delete(key);
      publish();
      schedule();
    },
    /**
     * 立即重新查询一个任务。编译通知保留查询错误直到收到新响应，避免重试时展示缓存状态。
     *
     * Re-queries one task immediately. A compile notice keeps its query error until a fresh
     * response arrives, so retrying does not display a cached execution state.
     */
    requery(key: string) {
      const entry = entries.get(key);
      if (!entry) {
        return;
      }
      entry.failures = 0;
      entry.due = Date.now();
      if (entry.snapshot.queryError && entry.snapshot.kind !== 'compile') {
        const snapshot = { ...entry.snapshot };
        delete snapshot.queryError;
        entry.snapshot = snapshot;
      }
      publish();
      schedule();
    },
    start,
  };
}

export type TaskTracker = ReturnType<typeof createTaskTracker>;
