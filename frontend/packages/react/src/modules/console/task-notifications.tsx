import { useHostTaskTracking } from './use-host-task-tracking.js';
import { memoryCompletionNotice } from './memory-completion-notice.js';
import { selectNotifiableTasks } from './select-notifiable-tasks.js';
import { useEffect, useRef } from 'react';
import { useTaskTrackerContext } from '../../shared/task-tracking/context.js';
import type { TrackedTask } from '../../shared/task-tracking/types.js';
import { normalizeTaskUri } from '../../shared/task-tracking/resource-uri.js';
import { useTaskNotices } from './use-task-notices.js';
import type { Locale } from '../../shared/locale.js';
import { useLocale } from '../../shared/locale-context.js';
import { getI18nRevision } from '../../i18n/instance.js';
import { resolveConsoleLocale } from './labels.js';
import { TaskNoticeStack } from './task-notice-stack.js';
import { StackedNotification } from './workbench-task-notice-stack.js';
import type {
  ConsoleTaskTrackingHandle,
  ConsoleTaskNoticeContent,
  ConsoleTaskNoticeOptions,
} from './types.js';
import { defaultNotice } from './default-task-notice.js';
import { renderTaskNotice } from './render-task-notice.js';

type OpenUri = (_uri: string) => void;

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
  useHostTaskTracking(tracker, onTaskTrackingChange);
  // Effect necessity: bridge the external scheduler's events to the imperative
  // notification API, including query updates that have no user event here.
  // Subscribe directly instead of mirroring task snapshots in React state;
  // cleanup unsubscribes, while the holder owns notice timers and portal cleanup.
  useEffect(() => {
    const noticeKey = (task: TrackedTask) =>
      options.current?.getKey?.(task) || task.key;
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
      const tasksByNotice = selectNotifiableTasks(
        tracker.getSnapshot(),
        hideCommandTaskNotifications,
        options.current,
        noticeKey,
      );
      const current = new Set(tasksByNotice.keys());
      for (const key of versions.current.keys()) {
        if (!current.has(key)) {
          versions.current.delete(key);
          api.remove(key);
        }
      }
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
          api.success(
            memoryCompletionNotice(key, target, open, dismiss, api.remove),
          );
          continue;
        }
        const content: ConsoleTaskNoticeContent = { ...defaults, ...override };
        const { type, notice } = renderTaskNotice({
          key,
          task,
          content,
          defaultTitle: defaults.title,
          canOpen: !!openUri.current,
          expanded: expanded.current.has(key),
          onToggle: () => {
            if (expanded.current.has(key)) expanded.current.delete(key);
            else expanded.current.add(key);
            versions.current.delete(key);
            update();
          },
          onAction: (id) => run(task, id),
          onDismiss: dismiss,
          onDismissAction: () => {
            dismiss();
            api.remove(key);
          },
        });
        api[type](notice);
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
