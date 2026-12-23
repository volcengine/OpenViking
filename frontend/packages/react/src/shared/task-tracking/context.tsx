import { attachTaskConnection } from './connection.js';
import {
  useMonitoringBinding,
  useMonitoringController,
} from '../monitoring/context.js';
import { rawClient, type BoundClient } from '../monitoring/binding.js';
import type { MonitoringSpan } from '../monitoring/trace/span.js';
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react';
import type { ReactNode } from 'react';
import { createOvClient } from '../../client/client.js';
import { useOvClient, useOvSignal } from '../../client/provider.js';
import type { OvClient, OvRequestOptions } from '../../client/types.js';
import { createNativeTaskService } from './native-service.js';
import { createTaskTracker, type TaskTracker } from './tracker.js';
import type { TaskService, TaskReference, TaskOrigin } from './types.js';

const Context = createContext<
  { tracker: TaskTracker; service?: TaskService; client: OvClient } | undefined
>(undefined);

export function TaskTrackingProvider({
  children,
  service,
  tracker: providedTracker,
}: {
  children: ReactNode;
  service?: TaskService;
  /**
   * 外部提供的调度器。宿主需要让多个区块共用同一个调度中心时传入，
   * 由宿主负责 start 与释放；省略时本 Provider 自建并自行管理。
   *
   * A tracker supplied by the host, for sharing one scheduler across blocks. The host owns
   * its start and teardown; omit to let this provider create and manage its own.
   */
  tracker?: TaskTracker;
}) {
  const inheritedClient = useOvClient('local');
  const [fallbackClient] = useState(() => createOvClient());
  const client = inheritedClient ?? fallbackClient;
  const [ownTracker] = useState(() => createTaskTracker());
  const tracker = providedTracker ?? ownTracker;
  // Effect necessity: an owned tracker carries the scheduler's timers and network queries.
  // Rendering must not start requests, and events cannot observe owner unmount.
  // start() returns cleanup that clears the timer and aborts outstanding queries.
  // 自建的调度器持有定时器与请求；外部提供的由宿主自行管理，这里不接管。
  useEffect(
    () => (providedTracker ? undefined : tracker.start()),
    [tracker, providedTracker],
  );
  const value = useMemo(
    () => ({ tracker, service, client }),
    [tracker, service, client],
  );
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

/** Shared in Console; standalone headless Bot hooks own an isolated fallback. */
export function useTaskTracking({
  requestOptions = {},
  scopeKey,
  taskService,
  origin: taskOrigin,
}: {
  requestOptions?: OvRequestOptions;
  scopeKey?: string;
  taskService?: TaskService;
  origin?: TaskOrigin;
}) {
  const inherited = useContext(Context);
  const monitoring = useMonitoringBinding();
  const domain = useMonitoringController();
  const inheritedClient = useOvClient('local');
  const inheritedSignal = useOvSignal();
  const [fallbackClient] = useState(() => createOvClient());
  const [fallbackTracker] = useState(() => createTaskTracker());
  const tracker = inherited?.tracker ?? fallbackTracker;
  const service = taskService ?? inherited?.service;
  const client = inheritedClient ?? inherited?.client ?? fallbackClient;
  const {
    baseUrl,
    apiKey,
    accountId,
    userId,
    resourceId,
    signal = inheritedSignal,
  } = requestOptions;
  const { source, connection } = useMemo(() => {
    const options = { baseUrl, apiKey, accountId, userId, resourceId, signal };
    const connection = {
      service: service ?? createNativeTaskService(client, options),
      monitoring,
    };
    const source = tracker.source(
      [
        // Monitoring wrappers do not create a different request identity.
        (client as OvClient & BoundClient)[rawClient] ?? client,
        baseUrl,
        apiKey,
        accountId,
        userId,
        resourceId,
        signal,
        scopeKey,
        service,
        // Sibling component frames share a polling domain. Different monitoring providers do not.
        domain,
      ],
      connection.service,
    );
    return { source, connection };
  }, [
    tracker,
    client,
    baseUrl,
    apiKey,
    accountId,
    userId,
    resourceId,
    signal,
    scopeKey,
    service,
    domain,
    monitoring,
  ]);
  // Effect necessity: standalone hooks own scheduler timers/queries; Console
  // supplies their owner otherwise. Rendering cannot start this external work.
  // Cleanup stops only the locally owned tracker and aborts its queries.
  useEffect(
    () => (inherited ? undefined : tracker.start()),
    [tracker, inherited],
  );
  // Effect necessity: retain the query source for this identity and subscribe to
  // its AbortSignal; neither render nor submission events cover owner changes.
  // Cleanup removes the listener and releases ownership, aborting/removing tasks
  // when the last owner leaves; late query results are ignored by the tracker.
  useEffect(() => {
    const detach = attachTaskConnection(source, connection);
    const release = tracker.retain(source);
    let released = false;
    const stop = () => {
      if (!released) {
        released = true;
        detach();
        release();
      }
    };
    if (signal?.aborted) {
      stop();
    } else {
      signal?.addEventListener('abort', stop, { once: true });
    }
    return () => {
      signal?.removeEventListener('abort', stop);
      stop();
    };
  }, [tracker, source, signal, connection]);
  const tasks = useSyncExternalStore(tracker.subscribe, tracker.getSnapshot);
  const track = useMemo(
    () =>
      (
        reference: TaskReference,
        monitoringOrigin?: MonitoringSpan,
        origin = taskOrigin,
      ) =>
        signal?.aborted
          ? `${source.key}:${reference.id}`
          : tracker.track(reference, source, monitoringOrigin, origin),
    [tracker, source, signal, taskOrigin],
  );
  return { tracker, source, tasks, track, signal };
}

export const useTaskTrackerContext = () => useContext(Context);
