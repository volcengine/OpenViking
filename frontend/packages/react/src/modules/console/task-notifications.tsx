import { Button } from '@arco-design/web-react';
import { useEffect, useRef } from 'react';
import { TaskNoticeResult } from './task-notice-result.js';
import { useTaskTrackerContext } from '../../shared/task-tracking/context.js';
import { isTaskTerminal } from '../../shared/task-tracking/types.js';
import type { TrackedTask } from '../../shared/task-tracking/types.js';
import { normalizeTaskUri } from '../../shared/task-tracking/resource-uri.js';
import { useTaskNotices } from './use-task-notices.js';

import { ChevronRightIcon } from '../../icons/index.js';
import { getFileTypeIcon } from '../../icons/file-type-icon.js';
import { ResourceLink } from '../../shared/resource-link/resource-link.js';
import { taskLabels } from '../../shared/task-status/labels.js';
import type { Locale } from '../../shared/locale.js';
import { useLocale } from '../../shared/locale-context.js';
import { getI18nRevision } from '../../i18n/instance.js';
import { resolveConsoleLocale } from './labels.js';
import { TaskNoticeStack } from './task-notice-stack.js';
import { StackedNotification } from './workbench-task-notice-stack.js';
import type {
  ConsoleTaskNoticeAction,
  ConsoleTaskTrackingHandle,
  ConsoleTaskNoticeContent,
  ConsoleTaskNoticeOptions,
} from './types.js';

type OpenUri = (_uri: string) => void;

/**
 * 由任务状态推导默认标题、说明和操作。宿主可用 `taskNotices.content` 覆盖任意一项。
 *
 * Derives the default title, description and actions from a task. The host can override
 * any of them through `taskNotices.content`.
 */
function defaultNotice(task: TrackedTask, _locale: Locale) {
  const labels = taskLabels();
  const { taskNotice } = resolveConsoleLocale();
  if (task.queryError) {
    return {
      title:
        task.kind === 'compile' && task.queryError.code === 'not-found'
          ? taskNotice.taskNotFound
          : taskNotice.queryFailed,
      description: '',
      actions: [{ id: 'requery' as const, label: taskNotice.requery }],
    };
  }
  // 标题同时带上任务类型：多条通知并排时，用户要能一眼分辨是哪类任务。
  // The title carries the task kind too: with several notices stacked, the kind is what tells
  // them apart at a glance.
  const kindCopy = task.kind ? taskNotice.kinds?.[task.kind] : undefined;
  const title =
    (task.status === 'completed'
      ? kindCopy?.completed
      : task.status === 'failed'
        ? kindCopy?.failed
        : task.status === 'cancelled'
          ? kindCopy?.cancelled
          : kindCopy?.running) ??
    (task.status === 'completed'
      ? taskNotice.completed
      : task.status === 'failed'
        ? taskNotice.failed
        : task.status === 'cancelled'
          ? taskNotice.cancelledTitle
          : taskNotice.runningTitle);
  const actions: ConsoleTaskNoticeAction[] = [];
  // 批量任务用后端给的计数说明进度，比只说「执行中」更有信息量。
  // Batch tasks describe progress with the backend counts, which says more than "running".
  const counts = task.counts;
  const progress = counts
    ? taskNotice.progress
        .replace('{completed}', String(counts.completed))
        .replace('{total}', String(counts.total))
    : undefined;
  let description = labels[task.status ?? 'submitted'];
  if (task.status === 'completed') {
    // 标题已经说了「任务完成」，说明改讲下一步能做什么，避免两句重复。
    // The title already says it finished; the description covers what can be done next.
    description = task.uri ? taskNotice.completedHint : '';
    if (task.uri) {
      actions.push({
        id: 'open-result',
        label: taskNotice.openResult,
        primary: true,
      });
    }
  } else if (task.status === 'failed') {
    description =
      counts && counts.completed > 0
        ? taskNotice.partialFailed
        : (task.error ?? taskNotice.failed);
    if (task.uri) {
      actions.push({
        id: 'open-result',
        label: taskNotice.openResult,
        primary: true,
      });
    }
    actions.push({ id: 'retry', label: taskNotice.retry });
  } else if (task.status === 'cancelled') {
    // 标题已说明取消；只有后端给了原因时才补一句，否则留空避免重复。
    // The title already says it was cancelled; show a reason only when the backend gave
    // one, otherwise stay empty rather than repeat the title.
    description = task.error ?? '';
  } else {
    description = progress ?? taskNotice.running;
  }
  const partial =
    task.status === 'failed' && Boolean(counts && counts.completed > 0);
  return {
    title: partial ? (kindCopy?.partial ?? taskNotice.partialTitle) : title,
    description,
    actions,
  };
}

export function ConsoleTaskNotifications({
  locale: localeProp,
  onOpenMemoryUri,
  notices,
  onTaskTrackingChange,
  hideCommandTaskNotifications,
  notificationStyle = 'native',
}: {
  locale: Locale;
  hideCommandTaskNotifications?: boolean;
  notificationStyle?: 'native' | 'workbench';
  onOpenMemoryUri?: OpenUri;
  /** 任务通知定制；省略时按状态使用默认标题、说明和按钮。 Per-task overrides; omit for the defaults. */
  notices?: ConsoleTaskNoticeOptions;
  /** 拿到登记句柄，供宿主登记自己维护进度的任务。 Receives the handle for host-owned tasks. */
  onTaskTrackingChange?: (
    _handle: ConsoleTaskTrackingHandle | undefined,
  ) => void;
}) {
  const locale = useLocale(localeProp);
  const copyRevision = getI18nRevision();
  const { tracker } = useTaskTrackerContext()!;
  const { taskNotice } = resolveConsoleLocale();
  const [api, taskNotices] = useTaskNotices();
  const hidden = useRef(new Set<string>());
  // open 记录这条通知当前绑定的是哪个打开回调：回调变化时也要重放通知，
  // 否则卡片上的链接会一直指向旧的宿主实现。
  // `open` records which open callback the notice is bound to: when it changes the notice must
  // replay too, otherwise the card's link keeps pointing at the old host implementation.
  const versions = useRef(
    new Map<string, { version: string; open?: OpenUri }>(),
  );
  // 展开明细的任务 key；明细默认收起，避免一条通知占满屏。
  // Task keys whose detail is expanded; detail starts collapsed so one notice stays compact.
  const expanded = useRef(new Set<string>());
  const options = useRef(notices);
  options.current = notices;
  const openUri = useRef(onOpenMemoryUri);
  openUri.current = onOpenMemoryUri;
  // Effect necessity: the host needs the scheduler's handle to register tasks whose
  // progress it owns; the handle only exists after the tracker is provided, and must be
  // withdrawn when that owner goes away.
  // 必要性：宿主需要调度句柄来登记自己维护进度的任务；句柄只在 tracker 就绪后存在，
  // 提供方消失时必须撤回。
  const trackingRef = useRef(onTaskTrackingChange);
  trackingRef.current = onTaskTrackingChange;
  useEffect(() => {
    if (!trackingRef.current) {
      return;
    }
    // identity 不含 tracker 本身：它是每个 tracker 内稳定的固定来源。
    // The identity excludes the tracker itself: this is a fixed source within each tracker.
    const source = tracker.source(['console-host-uploads'], {
      getTask: () => Promise.resolve({ id: '', status: undefined }),
    });
    const release = tracker.retain(source);
    trackingRef.current({
      track: (reference) => tracker.track(reference, source, undefined, 'host'),
      update: (key, snapshot) => tracker.update(key, snapshot),
      untrack: (key) => tracker.untrack(key),
    });
    return () => {
      trackingRef.current?.(undefined);
      release();
    };
  }, [tracker]);
  // Effect necessity: bridge the external scheduler's events to the imperative
  // notification API, including query updates that have no user event here.
  // Subscribe directly instead of mirroring task snapshots in React state;
  // cleanup unsubscribes, while the holder owns notice timers and portal cleanup.
  useEffect(() => {
    const noticeKey = (task: TrackedTask) =>
      options.current?.getKey?.(task) || task.key;
    const noticePriority = (task: TrackedTask) =>
      (isTaskTerminal(task.status) ? 4 : 0) +
      (task.uri ? 2 : 0) +
      (task.queryError ? 0 : 1);
    const run = (task: TrackedTask, actionId: string) => {
      if (actionId === 'requery') {
        // 重新查询保留通知，让结果原地更新。
        // Re-querying keeps the notice so its result updates in place.
        tracker.requery(task.key);
        return;
      }
      if (actionId === 'open-result' && task.uri) {
        // 打开结果与关闭通知分开：只有整批全部成功时才自动关闭。部分失败时保留卡片，
        // 否则失败条目的「重试」入口会随卡片一起消失，用户没有恢复的余地。
        // Opening a result is separate from dismissing the notice: it closes only when the whole
        // batch succeeded. A partial failure keeps the card, otherwise the failed entries' retry
        // action disappears with it and the user has no way back.
        const allSucceeded =
          !task.counts ||
          (task.counts.failed === 0 &&
            task.counts.completed >= task.counts.total);
        if (allSucceeded) {
          const key = noticeKey(task);
          hidden.current.add(key);
          api.remove(key);
        }
        // 统一校验 URI：宿主推入的值没有经过轮询那层的 normalizeTaskUri，未配置打开回调
        // 时直接 assign 会把用户带到任意地址。校验不通过就不导航。
        // Validate the URI uniformly: host-pushed values never went through the polling layer's
        // normalizeTaskUri, and assigning one directly would take the user anywhere when no open
        // callback is configured. Nothing navigates if validation fails.
        const target = normalizeTaskUri(task.uri);
        if (target) {
          if (openUri.current) {
            openUri.current(target);
          } else {
            window.location.assign(target);
          }
        }
        return;
      }
      options.current?.onAction?.(actionId, task);
    };
    const update = () => {
      // 宿主显式登记的任务始终展示；工具产生的任务只在有进展或结束时展示，
      // 避免一次工具调用就弹一条。
      // Tasks the host registered always show; tool-originated tasks show once they have
      // progress or finish, so a single tool call does not raise a notice.
      const trackedTasks = tracker
        .getSnapshot()
        .filter(
          (task) =>
            (task.kind !== 'compile' || task.status || task.queryError) &&
            !(hideCommandTaskNotifications && task.origins[0] === 'command') &&
            task.origins.some((origin) => origin !== 'command') &&
            (task.origins.includes('host') ||
              (task.kind !== 'resource' && task.origins.includes('tool')) ||
              isTaskTerminal(task.status) ||
              task.queryError) &&
            !options.current?.delegate?.(task),
        );
      const tasksByNotice = new Map<string, TrackedTask>();
      for (const task of trackedTasks) {
        const key = noticeKey(task);
        const previous = tasksByNotice.get(key);
        if (!previous || noticePriority(task) > noticePriority(previous)) {
          tasksByNotice.set(key, task);
        }
      }
      const current = new Set(tasksByNotice.keys());
      for (const key of versions.current.keys()) {
        if (!current.has(key)) {
          versions.current.delete(key);
          api.remove(key);
        }
      }
      const { memoryCommit, taskNotice } = resolveConsoleLocale();
      for (const [key, task] of tasksByNotice) {
        if (hidden.current.has(key)) {
          continue;
        }
        const memoryCompleted =
          task.status === 'completed' && task.origins.includes('memory-commit');
        const target =
          memoryCompleted &&
          task.result &&
          typeof task.result === 'object' &&
          'memory_diff_uri' in task.result
            ? normalizeTaskUri(task.result.memory_diff_uri)
            : undefined;
        const open = target ? onOpenMemoryUri : undefined;
        const defaults = defaultNotice(task, locale);
        const override = options.current?.content?.({ locale, task, defaults });
        if (override === null) {
          if (versions.current.delete(key)) {
            api.remove(key);
          }
          continue;
        }
        // 签名要覆盖通知展示的每一项，否则进度或明细变了也不会重渲染。
        // The signature covers everything the notice shows; otherwise progress or detail
        // changes would not re-render it.
        const version = JSON.stringify([
          locale,
          copyRevision,
          task.key,
          task.status,
          task.stage,
          task.error,
          task.queryError,
          task.uri,
          task.compile,
          override?.showResourceUri,
          task.counts,
          task.items,
          memoryCompleted,
          target,
        ]);
        const previous = versions.current.get(key);
        if (previous?.version === version && previous.open === open) {
          continue;
        }
        versions.current.set(key, { version, open });
        const dismiss = () => hidden.current.add(key);
        if (memoryCompleted) {
          api.success({
            id: key,
            className: 'ov-console__task-completion',
            title: target ? memoryCommit.saved : memoryCommit.success,
            content: target ?? memoryCommit.completed,
            duration: 5000,
            onDismiss: dismiss,
            btn: target ? (
              <Button
                type="primary"
                size="small"
                onClick={() => {
                  dismiss();
                  api.remove(key);
                  if (open) {
                    open(target);
                  } else {
                    window.location.assign(target);
                  }
                }}
              >
                {memoryCommit.view}
              </Button>
            ) : undefined,
          });
          continue;
        }
        const content: ConsoleTaskNoticeContent = { ...defaults, ...override };
        const resourceUri =
          content.showResourceUri === false ? undefined : task.uri;
        const actions = content.actions ?? [];
        const type =
          task.status === 'completed'
            ? 'success'
            : task.status === 'failed'
              ? 'error'
              : task.status === 'cancelled'
                ? 'info'
                : task.queryError
                  ? 'warning'
                  : 'loading';
        api[type]({
          id: key,
          title: content.title ?? defaults.title,
          content: (
            <>
              {task.kind === 'compile' &&
              task.status === 'completed' &&
              resourceUri ? (
                <TaskNoticeResult
                  description={content.description}
                  uri={resourceUri}
                />
              ) : (
                <>
                  {content.description ? (
                    <div>{content.description}</div>
                  ) : null}
                  {resourceUri ? (
                    // 产物直接给可点击的链接，点开由宿主决定怎么打开；没有 onOpenUri 时
                    // 保留纯文本，避免出现点了没反应的链接。
                    // The artifact is a real link and the host decides how to open it; without
                    // onOpenUri it stays plain text so a dead link never appears.
                    openUri.current ? (
                      <ResourceLink
                        uri={resourceUri}
                        className="ov-console__task-result"
                        onOpenUri={() => run(task, 'open-result')}
                      >
                        {resourceUri}
                      </ResourceLink>
                    ) : (
                      <div>{resourceUri}</div>
                    )
                  ) : null}
                </>
              )}
              {task.items?.length ? (
                <>
                  <button
                    type="button"
                    className="ov-console__task-toggle"
                    aria-expanded={expanded.current.has(key)}
                    onClick={() => {
                      // 展开状态属于展示，切换后重放一次通知即可，不需要额外的 store。
                      // Expansion is presentation: replaying the notice after a toggle is enough.
                      if (expanded.current.has(key)) {
                        expanded.current.delete(key);
                      } else {
                        expanded.current.add(key);
                      }
                      versions.current.delete(key);
                      update();
                    }}
                  >
                    <span>
                      {expanded.current.has(key)
                        ? (taskNotice.hideFileProgress ?? taskNotice.collapse)
                        : (taskNotice.fileProgress ?? taskNotice.expand)}
                    </span>
                    <ChevronRightIcon
                      aria-hidden="true"
                      className={
                        expanded.current.has(key)
                          ? 'ov-console__task-toggle-icon ov-console__task-toggle-icon--up'
                          : 'ov-console__task-toggle-icon'
                      }
                    />
                  </button>
                  {expanded.current.has(key) ? (
                    <ul className="ov-task-status__items" role="list">
                      {task.items.map((item) => {
                        // 明细行沿用文件系统的类型图标，同一份数据在两处看起来一致。
                        // Detail rows reuse the file system's type icon so the same data looks
                        // the same in both places.
                        const Icon = item.name
                          ? getFileTypeIcon(item.name)
                          : undefined;
                        return (
                          <li
                            key={item.key}
                            role="listitem"
                            data-item-state={item.state}
                            title={item.detail}
                          >
                            {Icon ? (
                              <Icon
                                aria-hidden="true"
                                className="ov-task-status__item-icon"
                              />
                            ) : null}
                            <span>{item.name ?? item.key}</span>
                          </li>
                        );
                      })}
                    </ul>
                  ) : null}
                </>
              ) : null}
            </>
          ),
          // 任务通知常驻，由用户关闭；自动消失会让「查看结果」来不及点。
          // Task notices stay until dismissed; auto-hiding would race the result action.
          duration: 0,
          onDismiss: dismiss,
          btn: actions.length ? (
            <>
              {actions.map((action) => (
                <Button
                  key={action.id}
                  size="small"
                  type={action.primary ? 'primary' : 'secondary'}
                  onClick={() => {
                    run(task, action.id);
                    if (action.dismissOnClick) {
                      dismiss();
                      api.remove(key);
                    }
                  }}
                >
                  {action.label}
                </Button>
              ))}
            </>
          ) : undefined,
        });
      }
    };
    update();
    return tracker.subscribe(update);
  }, [
    tracker,
    locale,
    copyRevision,
    api,
    onOpenMemoryUri,
    hideCommandTaskNotifications,
  ]);
  const stackProps = {
    notices: taskNotices,
    onRemove: api.remove,
    moreLabel: (count: number) =>
      taskNotice.moreNotices.replace('{count}', String(count)),
    collapseLabel: taskNotice.collapseAll,
    closeLabel: taskNotice.closeNotification,
  };
  return notificationStyle === 'workbench' ? (
    <StackedNotification
      {...stackProps}
      locale={locale}
      notices={taskNotices.map((notice) => ({ ...notice, duration: 0 }))}
    />
  ) : (
    <TaskNoticeStack {...stackProps} />
  );
}
