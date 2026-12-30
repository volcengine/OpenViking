import { Menu } from '@arco-design/web-react';
import { CheckIcon } from '../../icons/index.js';
import { usePreviewActionExposure } from '../../shared/analytics/preview-actions.js';
import type { FilePreviewAction } from './action-types.js';

export function PreviewMenuItem({
  itemKey,
  action,
  failureLabel,
  status,
  busy,
  className,
  disabled,
  execute,
}: {
  itemKey: string;
  action: FilePreviewAction;
  failureLabel: string;
  status: 'idle' | 'copied' | 'failed';
  busy: boolean;
  className?: string;
  disabled?: boolean;
  execute: () => void;
}) {
  const ref = usePreviewActionExposure([action]);
  const copied = status === 'copied';
  const feedback = copied
    ? action.copyFeedback?.successLabel
    : status === 'failed'
      ? failureLabel
      : undefined;
  return (
    <Menu.Item
      key={itemKey}
      role="none"
      className="ov-file-preview__menu-row"
      disabled={disabled}
    >
      <button
        ref={ref}
        type="button"
        role="menuitem"
        className={className}
        disabled={disabled}
        // Native disabling blurs a focused copy item and closes its menu.
        aria-disabled={
          disabled || (action.copyFeedback && busy) ? true : undefined
        }
        aria-busy={action.copyFeedback && busy ? true : undefined}
        onClick={(event) => {
          if (disabled) {
            event.preventDefault();
            return;
          }
          execute();
        }}
      >
        <span className="ov-file-preview__action-icon" aria-hidden="true">
          {copied ? <CheckIcon /> : action.icon}
        </span>
        <span className="ov-file-preview__menu-label">
          {feedback ?? action.label}
        </span>
        {action.copyFeedback ? (
          <span className="ov-path-copy-status" role="status">
            {feedback}
          </span>
        ) : null}
      </button>
    </Menu.Item>
  );
}
