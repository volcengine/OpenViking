import { Button, Tooltip } from '@arco-design/web-react';
import { usePreviewActionExposure } from '../../shared/analytics/preview-actions.js';

import { CheckIcon } from '../../icons/index.js';
import { CopyFeedbackPopover } from '../../shared/path-copy-button/copy-feedback-popover.js';
import { useCopyFeedback } from '../../shared/path-copy-button/use-copy-feedback.js';
import { FilePreviewMenu } from './file-preview-menu.js';
import { useFilePreviewCommands } from './file-preview-command-state.js';
import { normalizeFilePreviewActions } from './normalize-file-preview-actions.js';
import type {
  FilePreviewAction,
  FilePreviewActionItems,
} from './action-types.js';
import type { FilePreviewLabels } from './types.js';

export function FilePreviewActionList({
  items,
  disabled,
  text,
  pending,
  execute,
}: {
  items: FilePreviewActionItems;
  disabled: boolean;
  text: Required<FilePreviewLabels>;
  pending: boolean;
  execute: (action: FilePreviewAction) => Promise<boolean>;
}) {
  const exposure = usePreviewActionExposure(items);
  const groups = normalizeFilePreviewActions(items);
  const count = groups.reduce((total, group) => total + group.length, 0);
  const action = groups[0]?.[0];
  const { scope } = useFilePreviewCommands();
  // Same-name tabs without a path share no visible identity; the command scope
  // is what tells their pending writes and results apart.
  const identity = action?.copyFeedback
    ? JSON.stringify([scope, action.key, action.copyFeedback.identity])
    : undefined;
  const { status, copy } = useCopyFeedback(identity);
  if (!action) return null;
  const copyAction = action.copyFeedback;
  const copied = status === 'copied';
  if (count === 1 && copyAction) {
    return (
      <CopyFeedbackPopover
        label={action.label}
        feedback={
          copied
            ? copyAction.successLabel
            : status === 'failed'
              ? text.copyFailed
              : undefined
        }
        disabled={disabled || action.disabled}
      >
        <Button
          ref={exposure}
          size="small"
          type="default"
          iconOnly
          className={['ov-file-preview__toolbar-button', action.className]
            .filter(Boolean)
            .join(' ')}
          aria-label={action.label}
          disabled={disabled || action.disabled}
          aria-busy={pending}
          aria-disabled={pending}
          onClick={() => {
            if (!pending) void copy(() => execute(action));
          }}
          icon={
            <span className="ov-file-preview__action-icon" aria-hidden="true">
              {copied ? <CheckIcon /> : action.icon}
            </span>
          }
        />
      </CopyFeedbackPopover>
    );
  }
  return (
    <>
      {count === 1 ? (
        <Tooltip
          trigger={['hover', 'focus']}
          triggerProps={{ mouseEnterDelay: 0 }}
          content={action.label}
        >
          <Button
            ref={exposure}
            size="small"
            type="default"
            iconOnly
            className={['ov-file-preview__toolbar-button', action.className]
              .filter(Boolean)
              .join(' ')}
            aria-label={action.label}
            disabled={disabled || action.disabled || pending}
            loading={pending}
            aria-busy={pending || undefined}
            onClick={() => void execute(action)}
            icon={
              <span className="ov-file-preview__action-icon" aria-hidden="true">
                {action.icon}
              </span>
            }
          />
        </Tooltip>
      ) : (
        <FilePreviewMenu
          groups={groups}
          disabled={disabled}
          pending={pending}
          text={text}
          onSelect={execute}
        />
      )}
    </>
  );
}
