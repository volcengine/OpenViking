import { CheckIcon, CopyIcon } from '../../icons/index.js';
import { writeTextToClipboard } from '../../shared/clipboard.js';
import { CopyFeedbackPopover } from '../../shared/path-copy-button/copy-feedback-popover.js';
import { useCopyFeedback } from '../../shared/path-copy-button/use-copy-feedback.js';
import type { ExperienceDashboardLabels } from './types.js';

export function ExperienceCopyAction({
  value,
  labels: t,
  labelled = false,
  disabled = false,
}: {
  value?: string;
  labels: ExperienceDashboardLabels;
  labelled?: boolean;
  disabled?: boolean;
}) {
  const { status: state, copy } = useCopyFeedback(value);
  const label = labelled ? t.copy : (t.copyTrajectoryUri ?? t.copy);
  const copied = labelled ? t.copied : (t.trajectoryUriCopied ?? t.copied);
  const feedback =
    state === 'copied' ? copied : state === 'failed' ? t.copyFailed : label;
  const Icon = state === 'copied' ? CheckIcon : CopyIcon;
  const button = (
    <button
      type="button"
      className={[
        'ov-experience-dashboard__copy',
        labelled
          ? 'ov-experience-dashboard__copy--labelled'
          : 'ov-experience-dashboard__icon-button',
      ].join(' ')}
      aria-label={label}
      disabled={disabled || !value}
      onClick={() =>
        void copy(async () => {
          if (!value) return false;
          await writeTextToClipboard(value);
          return true;
        })
      }
    >
      <Icon width={14} height={14} aria-hidden="true" />
      {labelled ? (
        <span
          className="ov-copy-button-label"
          data-idle-label={t.copy}
          data-success-label={t.copied}
        >
          <span role="status">{feedback}</span>
        </span>
      ) : null}
    </button>
  );
  return labelled ? (
    button
  ) : (
    <CopyFeedbackPopover
      label={label}
      feedback={state === 'idle' ? undefined : feedback}
    >
      {button}
    </CopyFeedbackPopover>
  );
}
