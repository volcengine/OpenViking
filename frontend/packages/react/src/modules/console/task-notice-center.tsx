import { createContext, useCallback, useMemo, useState } from 'react';
import type { ReactNode } from 'react';

import { TaskTrackingProvider } from '../../shared/task-tracking/context.js';
import type { TaskService } from '../../shared/task-tracking/types.js';
import type { Locale } from '../../shared/locale.js';
import type { NotificationItem } from '../../shared/primitives/notification/types.js';
import { ConsoleTaskNotifications } from './task-notifications.js';
import { ConsoleTrackedTasks } from './tracked-tasks.js';
import type {
  ConsoleTaskNoticeOptions,
  ConsoleTaskTrackingHandle,
  ConsoleTrackedTaskReference,
} from './types.js';

/**
 * 调度句柄的 Context。导出它是为了让宿主在需要时用 `useContext` 取句柄；组件库不额外提供
 * `use*` 形式的公开 Hook，业务入口按约定只导出组件。
 *
 * The scheduler handle's context. It is exported so a host can read the handle with
 * `useContext`; the library ships no public `use*` hook for it, since business entries export
 * components only.
 */
export const TaskNoticeHandleContext = createContext<
  ConsoleTaskTrackingHandle | undefined
>(undefined);
const Context = TaskNoticeHandleContext;

/**
 * 外层是否已挂调度中心。已挂时 Console 不再渲染自己的通知，避免同一批任务渲染两遍。
 * Whether a notice center is already mounted. When it is, Console skips its own notice
 * rendering so one batch of tasks is not rendered twice.
 */
export const TaskNoticeCenterPresence = createContext(false);

type RenderNoticeChildren = (
  _handle: ConsoleTaskTrackingHandle | undefined,
) => ReactNode;

export interface TaskNoticeCenterProps {
  locale: Locale;
  /** 打开资源，供「查看结果」使用。 Opens a resource for the result action. */
  onOpenUri?: (_uri: string) => void;
  /** 任务通知定制。 Per-task notice overrides. */
  notices?: ConsoleTaskNoticeOptions;
  /** Workbench can retain its existing notification card and stack. */
  notificationStyle?: 'native' | 'workbench';
  /** 轮询任务的服务。 Service for polled tasks. */
  service?: TaskService;
  /** Host-discovered tasks to poll across child routes. */
  trackedTasks?: readonly ConsoleTrackedTaskReference[];
  /** 宿主注入的非任务通知（如全局请求报错），与任务通知共享同一堆叠容器。 */
  extraNotices?: readonly NotificationItem[];
  /** 关闭宿主注入通知时的回调。 */
  onRemoveExtraNotice?: (_id: string) => void;
  /** 宿主翻译刷新版本号；远端词条异步到达时递增以重放通知。 */
  translationRevision?: number;
  /**
   * 子树。传函数时拿到登记句柄，功能据此把任务登记进来；未挂调度中心时句柄为空。
   * The subtree. Passing a function hands over the registration handle so features can register
   * their tasks; the handle is undefined when no notice center is mounted.
   */
  children?: ReactNode | RenderNoticeChildren;
}

/**
 * 任务通知的唯一调度中心：轮询、去重、渲染都归它。宿主在页面级挂一个，
 * 各功能通过 children 函数拿到的句柄把任务登记进来，不各自渲染通知——否则同一条通知
 * 会在多处弹出，调度也就失去意义。
 *
 * The single scheduler for task notices: polling, de-duplication and rendering all live
 * here. Mount one per page; features register tasks through the handle that the children
 * function receives, instead of rendering notices of their own, which would make one notice
 * appear in several places and defeat the point of scheduling.
 */
export function TaskNoticeCenter({
  locale,
  onOpenUri,
  notices,
  notificationStyle = 'native',
  service,
  trackedTasks,
  extraNotices,
  onRemoveExtraNotice,
  translationRevision,
  children,
}: TaskNoticeCenterProps) {
  const [handle, setHandle] = useState<ConsoleTaskTrackingHandle>();
  const register = useCallback(
    (next: ConsoleTaskTrackingHandle | undefined) => {
      setHandle(next);
    },
    [],
  );
  const value = useMemo(() => handle, [handle]);
  return (
    <TaskTrackingProvider service={service}>
      {/* 这个标记只表达「是否已挂载调度中心」，与句柄是否就绪无关：写成 value={handle} 会
          让首次渲染（handle 尚为 undefined）判定为未挂载，多渲染一份通知再卸载。
          The flag only says whether a notice center is mounted, independent of the handle. Using
          the handle would read as "not mounted" on the first render while it is still undefined,
          rendering a duplicate set of notices that then unmounts. */}
      <TaskNoticeCenterPresence.Provider value={true}>
        <Context.Provider value={value}>
          <ConsoleTrackedTasks tasks={trackedTasks} />
          <ConsoleTaskNotifications
            locale={locale}
            notificationStyle={notificationStyle}
            {...(onOpenUri ? { onOpenMemoryUri: onOpenUri } : {})}
            {...(notices ? { notices } : {})}
            {...(extraNotices ? { extraNotices } : {})}
            {...(onRemoveExtraNotice ? { onRemoveExtraNotice } : {})}
            {...(translationRevision !== undefined
              ? { translationRevision }
              : {})}
            onTaskTrackingChange={register}
          />
          {/* 传函数时交出句柄；普通节点照常渲染，宿主可自行通过 children 函数取句柄。 */}
          {/* A function receives the handle; plain nodes render as usual. */}
          {typeof children === 'function' ? children(handle) : children}
        </Context.Provider>
      </TaskNoticeCenterPresence.Provider>
    </TaskTrackingProvider>
  );
}
