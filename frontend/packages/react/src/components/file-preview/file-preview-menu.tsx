import { Button, Dropdown, Menu, Divider } from '@arco-design/web-react';
import { usePreviewActionExposure } from '../../shared/analytics/preview-actions.js';

import { Fragment, useState } from 'react';
import { CheckIcon } from '../../icons/index.js';
import { useCopyFeedback } from '../../shared/path-copy-button/use-copy-feedback.js';

import MoreIcon from '../../../../icons/svg/file-preview/more.svg?react';
import type { FilePreviewAction } from './action-types.js';
import type { FilePreviewLabels } from './types.js';
import { useFilePreviewCommands } from './file-preview-command-state.js';

/** The preview owns commands and pending state; Dropdown owns menu interaction. */
export function FilePreviewMenu({
  groups,
  disabled,
  pending,
  text,
  onSelect,
}: {
  groups: readonly (readonly FilePreviewAction[])[];
  disabled: boolean;
  pending: boolean;
  text: Required<FilePreviewLabels>;
  onSelect: (action: FilePreviewAction) => Promise<boolean>;
}) {
  const visibleGroups = groups.filter((group) => group.length > 0);
  const { scope } = useFilePreviewCommands();
  const [feedbackAction, setFeedbackAction] = useState<{
    group: number;
    key: string;
  }>();
  // The menu surface unmounts when closed. Keep feedback with its trigger and
  // key it by scope alone: adding, removing or reordering another copy item
  // must not discard a pending write. The clicked group and key decide which
  // item shows the result.
  const { copy, status } = useCopyFeedback(scope);
  const select = (action: FilePreviewAction, group: number) => {
    if (pending) return;
    if (!action.copyFeedback) {
      void onSelect(action);
      return;
    }
    void copy(() => {
      setFeedbackAction({ group, key: action.key });
      return onSelect(action);
    });
  };
  if (visibleGroups.length === 0) return null;
  return (
    <Dropdown
      position="br"
      disabled={disabled}
      trigger={['hover', 'click']}
      triggerProps={{
        className: 'ov-file-preview__menu-surface',
        escToClose: true,
      }}
      droplist={
        <Menu
          className="ov-file-preview__menu"
          onClickMenuItem={(key) =>
            !visibleGroups.some((group) =>
              group.some((action) => action.key === key && action.copyFeedback),
            )
          }
        >
          {visibleGroups.map((group, index) => (
            <Fragment key={index}>
              {index > 0 ? (
                <Divider className="ov-preview-menu-divider" />
              ) : null}
              {group.map((action) => (
                <PreviewMenuItem
                  key={action.key}
                  className={['ov-file-preview__menu-item', action.className]
                    .filter(Boolean)
                    .join(' ')}
                  action={action}
                  disabled={
                    disabled ||
                    action.disabled ||
                    (!action.copyFeedback && pending)
                  }
                  busy={pending}
                  status={
                    feedbackAction?.group === index &&
                    feedbackAction.key === action.key
                      ? status
                      : 'idle'
                  }
                  failureLabel={text.copyFailed}
                  execute={() => select(action, index)}
                />
              ))}
            </Fragment>
          ))}
        </Menu>
      }
    >
      <Button
        size="small"
        type="default"
        iconOnly
        className="ov-file-preview__toolbar-button"
        aria-label={text.moreActions}
        aria-haspopup="menu"
        title={text.moreActions}
        disabled={disabled}
        aria-busy={pending}
      >
        <MoreIcon width={16} height={16} aria-hidden="true" />
      </Button>
    </Dropdown>
  );
}

function PreviewMenuItem({
  action,
  failureLabel,
  status,
  busy,
  execute,
  ...props
}: {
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
      key={action.key}
      {...props}
      ref={ref}
      // Native disabling blurs a focused copy item and closes its menu.
      aria-disabled={action.copyFeedback && busy ? true : undefined}
      aria-busy={action.copyFeedback && busy ? true : undefined}
      onClick={execute}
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
    </Menu.Item>
  );
}
