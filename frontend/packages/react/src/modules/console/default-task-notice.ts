import type { TrackedTask } from '../../shared/task-tracking/types.js';
import type { Locale } from '../../shared/locale.js';
import { resolveConsoleLocale } from './labels.js';
import type { ConsoleTaskNoticeAction } from './types.js';

/**
 * 由任务状态推导默认标题、说明和操作。宿主可用 `taskNotices.content` 覆盖任意一项。
 *
 * Derives the default title, description and actions from a task. The host can override
 * any of them through `taskNotices.content`.
 */
export function defaultNotice(task: TrackedTask, _locale: Locale) {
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
  let description: string;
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
