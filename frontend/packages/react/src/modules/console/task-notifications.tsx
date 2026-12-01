import { useHostTaskHandle } from './use-host-task-handle.js';
import { useEffect, useRef } from 'react';
import { useTaskTrackerContext } from '../../shared/task-tracking/context.js';
import { isTaskTerminal } from '../../shared/task-tracking/types.js';
import type { TrackedTask } from '../../shared/task-tracking/types.js';
import { normalizeTaskUri } from '../../shared/task-tracking/resource-uri.js';
import { useNotification } from '../../shared/primitives/notification/index.js';
import { Button } from '../../shared/primitives/button/button.js';
import {
  defaultNotice,
  TaskNoticeContent,
  taskNoticeType,
  taskNoticeButtons,
} from './task-notice-content.js';
import type { Locale } from '../../shared/locale.js';
import { resolveConsoleLocale } from './labels.js';
import { TaskNoticeStack } from './task-notice-stack.js';
import type {
  ConsoleTaskTrackingHandle,
  ConsoleTaskNoticeContent,
  ConsoleTaskNoticeOptions,
} from './types.js';

type OpenUri = (_uri: string) => void;

export function ConsoleTaskNotifications({
  locale,
  onOpenMemoryUri,
  notices,
  onTaskTrackingChange,
  hideCommandTaskNotifications,
}: {
  locale: Locale;
  hideCommandTaskNotifications?: boolean;
  onOpenMemoryUri?: OpenUri;
  /** 任务通知定制；省略时按状态使用默认标题、说明和按钮。 Per-task overrides; omit for the defaults. */
  notices?: ConsoleTaskNoticeOptions;
  /** 拿到登记句柄，供宿主登记自己维护进度的任务。 Receives the handle for host-owned tasks. */
  onTaskTrackingChange?: (
    handle: ConsoleTaskTrackingHandle | undefined,
  ) => void;
}) {
  const { tracker } = useTaskTrackerContext()!;
  const { taskNotice } = resolveConsoleLocale(locale);
  const [api, holder] = useNotification({
    locale,
    renderList: (input) => (
      <TaskNoticeStack
        {...input}
        moreLabel={(count) =>
          taskNotice.moreNotices.replace('{count}', String(count))
        }
        collapseLabel={taskNotice.collapseAll}
      />
    ),
  });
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
  useHostTaskHandle(tracker, onTaskTrackingChange);
  // Effect necessity: bridge the external scheduler's events to the imperative
  // notification API, including query updates that have no user event here.
  // Subscribe directly instead of mirroring task snapshots in React state;
  // cleanup unsubscribes, while the holder owns notice timers and portal cleanup.
  useEffect(() => {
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
          hidden.current.add(task.key);
          api.remove(task.key);
        }
        // 统一校验 URI：宿主推入的值没有经过轮询那层的 normalizeTaskUri，未配置打开回调
        // 时直接 assign 会把用户带到任意地址。校验不通过就不导航。
        // Validate the URI uniformly: host-pushed values never went through the polling layer's
        // normalizeTaskUri, and assigning one directly would take the user anywhere when no open
        // callback is configured. Nothing navigates if validation fails.
        const target = normalizeTaskUri(task.uri);
        if (target) {
          if (openUri.current) openUri.current(target);
          else window.location.assign(target);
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
      const tasks = tracker
        .getSnapshot()
        .filter(
          (task) =>
            !(hideCommandTaskNotifications && task.origins[0] === 'command') &&
            task.origins.some((origin) => origin !== 'command') &&
            (task.origins.includes('host') ||
              (task.kind !== 'resource' && task.origins.includes('tool')) ||
              isTaskTerminal(task.status) ||
              task.queryError),
        );
      const current = new Set(tasks.map((task) => task.key));
      for (const key of versions.current.keys()) {
        if (!current.has(key)) {
          versions.current.delete(key);
          api.remove(key);
        }
      }
      const { memoryCommit, taskNotice } = resolveConsoleLocale(locale);
      for (const task of tasks) {
        if (hidden.current.has(task.key)) {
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
        // 签名要覆盖通知展示的每一项，否则进度或明细变了也不会重渲染。
        // The signature covers everything the notice shows; otherwise progress or detail
        // changes would not re-render it.
        const version = JSON.stringify([
          locale,
          task.status,
          task.stage,
          task.error,
          task.queryError,
          task.uri,
          task.counts,
          task.items,
          memoryCompleted,
          target,
        ]);
        const previous = versions.current.get(task.key);
        if (previous?.version === version && previous.open === open) {
          continue;
        }
        versions.current.set(task.key, { version, open });
        const dismiss = () => hidden.current.add(task.key);
        if (memoryCompleted) {
          api.success({
            id: task.key,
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
                  api.remove(task.key);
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
        const defaults = defaultNotice(task, locale);
        const override = options.current?.content?.({ locale, task, defaults });
        const content: ConsoleTaskNoticeContent = { ...defaults, ...override };
        api[taskNoticeType(task)]({
          id: task.key,
          title: content.title ?? defaults.title,
          content: (
            <TaskNoticeContent
              task={task}
              description={content.description}
              taskNotice={taskNotice}
              canOpen={Boolean(openUri.current)}
              expanded={expanded.current.has(task.key)}
              onOpen={() => run(task, 'open-result')}
              onToggle={() => {
                if (!expanded.current.delete(task.key))
                  expanded.current.add(task.key);
                versions.current.delete(task.key);
                update();
              }}
            />
          ),
          // 任务通知常驻，由用户关闭；自动消失会让「查看结果」来不及点。
          // Task notices stay until dismissed; auto-hiding would race the result action.
          duration: 0,
          onDismiss: dismiss,
          btn: taskNoticeButtons(content.actions ?? [], (id) => run(task, id)),
        });
      }
    };
    update();
    return tracker.subscribe(update);
  }, [tracker, locale, api, onOpenMemoryUri, hideCommandTaskNotifications]);
  return holder;
}
