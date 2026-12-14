import { Fragment, useId, type ReactNode } from 'react';
import { Tooltip } from '@arco-design/web-react';
import { useViewActive } from '../../shared/view-activity.js';
import type { VikingBotQuickInput } from './capabilities.js';

export function QuickInputs({
  items,
  onSelect,
  disabled,
  renderQuickInputTooltip: HostTooltip,
}: {
  items?: readonly VikingBotQuickInput[];
  onSelect: (item: VikingBotQuickInput) => void;
  disabled?: boolean;
} & {
  renderQuickInputTooltip?: import('./types.js').VikingBotComposerSlots['quickInputTooltip'];
}) {
  const active = useViewActive();
  const descriptionPrefix = useId();
  if (!items?.length) return null;
  return (
    <div className="ov-viking-bot__quick-inputs">
      {items.map((item, index) => {
        const description = item.description;
        const descriptionId = description
          ? `${descriptionPrefix}-${index}`
          : undefined;
        const trigger = (
          <button
            type="button"
            aria-describedby={HostTooltip ? undefined : descriptionId}
            disabled={disabled}
            onClick={() => onSelect(item)}
          >
            {item.icon && (
              <span className="ov-viking-bot__quick-input-icon">
                {item.icon}
              </span>
            )}
            <span className="ov-viking-bot__quick-input-label">
              {item.label}
            </span>
          </button>
        );
        let shortcut: ReactNode = trigger;
        if (description) {
          shortcut = HostTooltip ? (
            <HostTooltip description={description} button={trigger} />
          ) : (
            <>
              <span id={descriptionId} hidden>
                {description}
              </span>
              <Tooltip
                trigger={['hover', 'focus']}
                escToClose
                content={!active ? null : description}
              >
                {trigger}
              </Tooltip>
            </>
          );
        }
        return <Fragment key={item.id}>{shortcut}</Fragment>;
      })}
    </div>
  );
}
