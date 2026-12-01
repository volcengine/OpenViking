import type { ReactNode } from 'react';
import { Button } from '../../../shared/primitives/button/button.js';
import CloseIcon from '../../../../../icons/svg/viking-bot/context-close.svg?react';
import type { InteractionLabels } from './labels.js';

/** The card header: the question title and the close icon that abandons the interaction. */
export function InteractionHeader({
  id,
  title,
  labels,
  disabled,
  onCancel,
}: {
  id: string;
  title: ReactNode;
  labels: InteractionLabels;
  disabled: boolean;
  onCancel?: () => void;
}) {
  return (
    <div className="ov-viking-bot__interaction-header">
      <h3 tabIndex={-1} id={id} className="ov-viking-bot__interaction-title">
        {title}
      </h3>
      {onCancel ? (
        <Button
          type="text"
          iconOnly
          className="ov-viking-bot__interaction-close"
          aria-label={labels.cancel}
          disabled={disabled}
          onClick={onCancel}
        >
          <CloseIcon width={14} height={14} />
        </Button>
      ) : null}
    </div>
  );
}
