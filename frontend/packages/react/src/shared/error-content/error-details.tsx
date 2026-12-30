import { Button } from '@arco-design/web-react';
import { useState } from 'react';
import { CheckIcon, ChevronRightIcon, CopyIcon } from '../../icons/index.js';
import { CopyFeedbackPopover } from '../path-copy-button/copy-feedback-popover.js';
import { useCopyFeedback } from '../path-copy-button/use-copy-feedback.js';
import type { ErrorContentLabels } from './types.js';

export function ErrorDetailsToggle({
  open,
  labels,
  onToggle,
}: {
  open: boolean;
  labels: Required<ErrorContentLabels>;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      className="ov-error-content__details-toggle"
      aria-expanded={open}
      onClick={onToggle}
    >
      <ChevronRightIcon
        className={
          open
            ? 'ov-error-content__details-chevron ov-error-content__details-chevron--open'
            : 'ov-error-content__details-chevron'
        }
        aria-hidden="true"
      />
      <span>{open ? labels.hideDetails : labels.details}</span>
    </button>
  );
}

export function ErrorDetailsPanel({
  details,
  labels,
}: {
  details: string;
  labels: Required<ErrorContentLabels>;
}) {
  const { copy, status: copyState } = useCopyFeedback(details);

  const handleCopy = () => {
    void copy(async () => {
      if (!navigator.clipboard?.writeText) {
        return false;
      }
      await navigator.clipboard.writeText(details);
      return true;
    });
  };

  const copyFeedback =
    copyState === 'copied'
      ? labels.copied
      : copyState === 'failed'
        ? labels.copyFailed
        : undefined;

  return (
    <div className="ov-error-content__details-panel">
      <div className="ov-error-content__details-bar">
        <span className="ov-error-content__details-title">
          {labels.detailsTitle}
        </span>
        <CopyFeedbackPopover label={labels.copyDetails} feedback={copyFeedback}>
          <Button
            size="mini"
            type="text"
            htmlType="button"
            aria-label={labels.copyDetails}
            className={
              copyState === 'failed'
                ? 'ov-error-content__details-copy ov-error-content__details-copy--failed'
                : 'ov-error-content__details-copy'
            }
            icon={
              copyState === 'copied' ? (
                <CheckIcon aria-hidden="true" />
              ) : (
                <CopyIcon aria-hidden="true" />
              )
            }
            onClick={handleCopy}
          />
        </CopyFeedbackPopover>
      </div>
      <pre className="ov-error-content__details-code">{details}</pre>
    </div>
  );
}

export function ErrorDetails({
  details,
  labels,
}: {
  details: string;
  labels: Required<ErrorContentLabels>;
}) {
  const [open, setOpen] = useState(false);

  return (
    <div className="ov-error-content__details">
      <ErrorDetailsToggle
        open={open}
        labels={labels}
        onToggle={() => setOpen((current) => !current)}
      />
      {open ? <ErrorDetailsPanel details={details} labels={labels} /> : null}
    </div>
  );
}
