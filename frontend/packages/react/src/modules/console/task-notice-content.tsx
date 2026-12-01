import { Button } from '../../shared/primitives/button/button.js';
import type { Locale } from '../../shared/locale.js';
import type { TrackedTask } from '../../shared/task-tracking/types.js';
import { ChevronRightIcon } from '../../icons/index.js';
import { getFileTypeIcon } from '../../icons/file-type-icon.js';
import { ResourceLink } from '../../shared/resource-link/resource-link.js';
import { resolveConsoleLocale } from './labels.js';
import type {
  ConsoleTaskNoticeAction,
  ConsoleTaskNoticeContent,
} from './types.js';

/**
 * 由任务状态推导默认标题、说明和操作。宿主可用 `taskNotices.content` 覆盖任意一项。
 *
 * Derives the default title, description and actions from a task. The host can override
 * any of them through `taskNotices.content`.
 */
export function defaultNotice(task: TrackedTask, locale: Locale) {
  const { taskNotice } = resolveConsoleLocale(locale);
  // 标题按状态给出，任务类型交给说明文字，避免每条都只写「资源导入」。
  // The title follows the status and the kind moves into the description, so every notice
  // does not read the same.
  const title =
    task.status === 'completed'
      ? taskNotice.completed
      : task.status === 'failed'
        ? taskNotice.failed
        : task.status === 'cancelled'
          ? taskNotice.cancelledTitle
          : taskNotice.runningTitle;
  const actions: ConsoleTaskNoticeAction[] = [];
  // 批量任务用后端给的计数说明进度，比只说「执行中」更有信息量。
  // Batch tasks describe progress with the backend counts, which says more than "running".
  const counts = task.counts;
  const progress = counts
    ? taskNotice.progress
        .replace('{completed}', String(counts.completed))
        .replace('{total}', String(counts.total))
    : undefined;
  let description: string;
  if (task.queryError) {
    // 查询失败不改变任务状态，只说明暂时读不到；恢复靠重新查询。
    // A query failure does not change the task status; it only means the status is
    // temporarily unreadable, and recovery is a fresh query.
    description = taskNotice.queryFailed;
    actions.push({ id: 'requery', label: taskNotice.requery });
  } else if (task.status === 'completed') {
    // 标题已经说了「任务完成」，说明改讲下一步能做什么，避免两句重复。
    // The title already says it finished; the description covers what can be done next.
    description = task.uri ? taskNotice.completedHint : '';
    if (task.uri)
      actions.push({
        id: 'open-result',
        label: taskNotice.openResult,
        primary: true,
      });
  } else if (task.status === 'failed') {
    description =
      counts && counts.completed > 0
        ? taskNotice.partialFailed
        : (task.error ?? taskNotice.failed);
    if (task.uri)
      actions.push({
        id: 'open-result',
        label: taskNotice.openResult,
        primary: true,
      });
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
    title: partial ? taskNotice.partialTitle : title,
    description,
    actions,
  };
}

export function TaskNoticeContent({
  task,
  description,
  taskNotice,
  canOpen,
  expanded,
  onOpen,
  onToggle,
}: {
  task: TrackedTask;
  description?: ConsoleTaskNoticeContent['description'];
  taskNotice: ReturnType<typeof resolveConsoleLocale>['taskNotice'];
  canOpen: boolean;
  expanded: boolean;
  onOpen: () => void;
  onToggle: () => void;
}) {
  return (
    <>
      {description ? <div>{description}</div> : null}
      {task.uri ? (
        // 产物直接给可点击的链接，点开由宿主决定怎么打开；没有 onOpenUri 时
        // 保留纯文本，避免出现点了没反应的链接。
        // The artifact is a real link and the host decides how to open it; without
        // onOpenUri it stays plain text so a dead link never appears.
        canOpen ? (
          <ResourceLink
            uri={task.uri}
            className="ov-console__task-result"
            onOpenUri={onOpen}
          >
            {task.uri}
          </ResourceLink>
        ) : (
          <div>{task.uri}</div>
        )
      ) : null}
      {task.items?.length ? (
        <>
          <button
            type="button"
            className="ov-console__task-toggle"
            aria-expanded={expanded}
            onClick={onToggle}
          >
            <span>{expanded ? taskNotice.collapse : taskNotice.expand}</span>
            <ChevronRightIcon
              aria-hidden="true"
              className={
                expanded
                  ? 'ov-console__task-toggle-icon ov-console__task-toggle-icon--up'
                  : 'ov-console__task-toggle-icon'
              }
            />
          </button>
          {expanded ? (
            <ul className="ov-task-status__items">
              {task.items.map((item) => {
                // 明细行沿用文件系统的类型图标，同一份数据在两处看起来一致。
                // Detail rows reuse the file system's type icon so the same data looks
                // the same in both places.
                const Icon = item.name ? getFileTypeIcon(item.name) : undefined;
                return (
                  <li
                    key={item.key}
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
  );
}

export function taskNoticeType(task: TrackedTask) {
  return task.status === 'completed'
    ? 'success'
    : task.status === 'failed'
      ? 'error'
      : task.status === 'cancelled'
        ? 'info'
        : task.queryError
          ? 'warning'
          : 'loading';
}

export function taskNoticeButtons(
  actions: readonly ConsoleTaskNoticeAction[],
  onAction: (id: string) => void,
) {
  return actions.length ? (
    <>
      {actions.map((action) => (
        <Button
          key={action.id}
          size="small"
          {...(action.primary ? { type: 'primary' as const } : {})}
          onClick={() => onAction(action.id)}
        >
          {action.label}
        </Button>
      ))}
    </>
  ) : undefined;
}
