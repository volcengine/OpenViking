import { Button } from '@arco-design/web-react';
import { resolveConsoleLocale } from './labels.js';
import { TaskNoticeResult } from './task-notice-result.js';

export function memoryCompletionNotice(
  key: string,
  target: string | undefined,
  open: ((uri: string) => void) | undefined,
  dismiss: () => void,
  remove: (key: string) => void,
) {
  const { memoryCommit } = resolveConsoleLocale();
  return {
    id: key,
    className: 'ov-console__task-completion',
    title: target ? memoryCommit.saved : memoryCommit.success,
    content: target ? (
      <TaskNoticeResult uri={target} />
    ) : (
      memoryCommit.completed
    ),
    duration: 5000,
    onDismiss: dismiss,
    btn: target ? (
      <Button
        type="primary"
        size="small"
        onClick={() => {
          dismiss();
          remove(key);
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
  };
}
