import { VikingBotIcon } from '../../icons/viking-bot-icons.js';
import type {
  VikingBotInputFeatures,
  VikingBotQuickInput,
} from './capabilities.js';
import type { VikingBotLabels } from './model.js';
import { QuickInputs } from './quick-inputs.js';
import type { ComponentProps, ReactNode } from 'react';

export function VikingBotEmptyState({
  content,
  ...props
}: ComponentProps<typeof VikingBotWelcome> & { content?: ReactNode }) {
  return (
    <div
      className={`ov-viking-bot__empty${content === undefined ? ' ov-viking-bot__empty--welcome' : ''}`}
    >
      {content === undefined ? <VikingBotWelcome {...props} /> : content}
    </div>
  );
}

export function VikingBotWelcome({
  labels,
  quickInputs,
  renderQuickInputTooltip,
  onSelect,
  disabled,
}: {
  labels: Required<VikingBotLabels>;
  onSelect: (input: VikingBotQuickInput) => void;
  disabled?: boolean;
} & Pick<VikingBotInputFeatures, 'quickInputs'> & {
    renderQuickInputTooltip?: import('./types.js').VikingBotComposerSlots['quickInputTooltip'];
  }) {
  return (
    <div className="ov-viking-bot__home">
      <div className="ov-viking-bot__home-intro">
        <div className="ov-viking-bot__home-illustration" aria-hidden="true">
          <span className="ov-viking-bot__home-bulb">
            <VikingBotIcon name="bulb" width={24} height={24} />
          </span>
          <span className="ov-viking-bot__home-book">
            <VikingBotIcon
              name="book"
              width={24}
              height={24}
              viewBox="-2.833333 -3.5 20 19.2"
            />
          </span>
          <span className="ov-viking-bot__home-video">
            <VikingBotIcon name="video" width={24} height={24} />
          </span>
        </div>
        <div className="ov-viking-bot__home-text">
          <h2>{labels.welcomeTitle}</h2>
          <p>{labels.welcomeDescription}</p>
        </div>
      </div>
      <QuickInputs
        items={quickInputs}
        renderQuickInputTooltip={renderQuickInputTooltip}
        onSelect={onSelect}
        disabled={disabled}
      />
    </div>
  );
}
