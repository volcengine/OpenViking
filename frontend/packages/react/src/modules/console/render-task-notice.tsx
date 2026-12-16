import { Button } from '@arco-design/web-react';
import type { ReactNode } from 'react';
import { ChevronRightIcon } from '../../icons/index.js';
import { getFileTypeIcon } from '../../icons/file-type-icon.js';
import { ResourceLink } from '../../shared/resource-link/resource-link.js';
import type { TrackedTask } from '../../shared/task-tracking/types.js';
import type { ConsoleTaskNoticeContent } from './types.js';
import { resolveConsoleLocale } from './labels.js';
import { TaskNoticeResult } from './task-notice-result.js';
import type { TaskNotice } from './use-task-notices.js';

export function renderTaskNotice({
  key,
  task,
  content,
  defaultTitle,
  canOpen,
  expanded,
  onToggle,
  onAction,
  onDismiss,
  onDismissAction,
}: {
  key: string;
  task: TrackedTask;
  content: ConsoleTaskNoticeContent;
  defaultTitle: ReactNode;
  canOpen: boolean;
  expanded: boolean;
  onToggle: () => void;
  onAction: (id: string) => void;
  onDismiss: () => void;
  onDismissAction: () => void;
}): {
  type: 'success' | 'error' | 'info' | 'warning' | 'loading';
  notice: Omit<TaskNotice, 'type' | 'expires'>;
} {
  const { taskNotice } = resolveConsoleLocale();
  const resourceUri = content.showResourceUri === false ? undefined : task.uri;
  const actions = content.actions ?? [];
  const type =
    content.type ??
    (task.status === 'completed'
      ? 'success'
      : task.status === 'failed'
        ? 'error'
        : task.status === 'cancelled'
          ? 'info'
          : task.queryError
            ? 'warning'
            : 'loading');
  return {
    type,
    notice: {
      id: key,
      title: content.title ?? defaultTitle,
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
              {content.description ? <div>{content.description}</div> : null}
              {resourceUri ? (
                // 产物直接给可点击的链接，点开由宿主决定怎么打开；没有 onOpenUri 时
                // 保留纯文本，避免出现点了没反应的链接。
                // The artifact is a real link and the host decides how to open it; without
                // onOpenUri it stays plain text so a dead link never appears.
                canOpen ? (
                  <ResourceLink
                    uri={resourceUri}
                    className="ov-console__task-result"
                    onOpenUri={() => onAction('open-result')}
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
                aria-expanded={expanded}
                onClick={onToggle}
              >
                <span>
                  {expanded
                    ? (taskNotice.hideFileProgress ?? taskNotice.collapse)
                    : (taskNotice.fileProgress ?? taskNotice.expand)}
                </span>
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
                // eslint-disable-next-line jsx-a11y/no-redundant-roles -- Host tests and screen readers rely on explicit list roles across custom styles.
                <ul className="ov-task-status__items" role="list">
                  {task.items.map((item) => {
                    // 明细行沿用文件系统的类型图标，同一份数据在两处看起来一致。
                    // Detail rows reuse the file system's type icon so the same data looks
                    // the same in both places.
                    const Icon = item.name
                      ? getFileTypeIcon(item.name)
                      : undefined;
                    return (
                      // eslint-disable-next-line jsx-a11y/no-redundant-roles -- Matches explicit list role above.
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
      onDismiss,
      btn: actions.length ? (
        <>
          {actions.map((action) => (
            <Button
              key={action.id}
              size="small"
              type={action.primary ? 'primary' : 'secondary'}
              onClick={() => {
                onAction(action.id);
                if (action.dismissOnClick) {
                  onDismissAction();
                }
              }}
            >
              {action.label}
            </Button>
          ))}
        </>
      ) : undefined,
    },
  };
}
