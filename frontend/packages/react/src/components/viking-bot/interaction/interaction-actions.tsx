import { Button } from '../../../shared/primitives/button/button.js';
import type { InteractionLabels } from './labels.js';

/** The card footer: an optional previous button and the equal-width next or submit button. */
export function InteractionActions({
  labels,
  disabled,
  submitting,
  onPrevious,
  submitDisabled,
}: {
  labels: InteractionLabels;
  disabled: boolean;
  submitting: boolean;
  onPrevious?: () => void;
  submitDisabled?: boolean;
}) {
  return (
    <div className="ov-viking-bot__interaction-footer">
      {onPrevious ? (
        <Button type="outline" disabled={disabled} onClick={onPrevious}>
          {labels.previous}
        </Button>
      ) : null}
      <Button
        type="primary"
        htmlType="submit"
        loading={submitting}
        disabled={disabled || submitDisabled}
      >
        {labels.submit}
      </Button>
    </div>
  );
}
