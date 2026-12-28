import type { Ref } from 'react';
import { CheckIcon, CopyIcon } from '../../icons/index.js';
import { CopyFeedbackPopover } from './copy-feedback-popover.js';
import { useCopyFeedback } from './use-copy-feedback.js';

export interface PathCopyButtonProps {
  label: string;
  successLabel: string;
  failureLabel: string;
  disabled?: boolean;
  buttonRef?: Ref<HTMLButtonElement>;
  onClick: () => Promise<boolean>;
}

/** Instance-local feedback shared by current and historical node paths. */
export function PathCopyButton({
  label,
  successLabel,
  failureLabel,
  disabled = false,
  buttonRef,
  onClick,
}: PathCopyButtonProps) {
  const { copy, status } = useCopyFeedback();
  const copied = status === 'copied';
  const Icon = copied ? CheckIcon : CopyIcon;
  return (
    <CopyFeedbackPopover
      label={label}
      feedback={
        copied ? successLabel : status === 'failed' ? failureLabel : undefined
      }
      disabled={disabled}
    >
      <button
        ref={buttonRef}
        type="button"
        className="ov-path-copy-button"
        aria-label={label}
        disabled={disabled}
        data-copied={copied || undefined}
        onClick={() => void copy(onClick)}
      >
        <Icon width={14} height={14} aria-hidden="true" />
      </button>
    </CopyFeedbackPopover>
  );
}
