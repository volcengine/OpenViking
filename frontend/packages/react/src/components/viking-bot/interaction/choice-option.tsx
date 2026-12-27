import type { ReactNode } from 'react';
import { Tooltip } from '@arco-design/web-react';
import { useViewActive } from '../../../shared/view-activity.js';
import type { VikingBotInteractionOption } from './types.js';
import { useTruncated } from './use-truncated.js';

/** One radio row of a choice list, with an optional trailing action and a hint for clipped text. */
export function ChoiceOption({
  option,
  index,
  name,
  checked,
  disabled,
  tooltip,
  onSelect,
}: {
  option: VikingBotInteractionOption;
  index: number;
  name: string;
  checked: boolean;
  disabled: boolean;
  tooltip?: string;
  onSelect: () => void;
}): ReactNode {
  const active = useViewActive();
  const { ref: pathRef, truncated: pathTruncated } =
    useTruncated<HTMLSpanElement>(
      typeof option.label === 'string' ? option.label : undefined,
    );
  const description =
    tooltip && typeof option.description === 'string'
      ? option.description
      : undefined;
  const { ref: descriptionRef, truncated: descriptionTruncated } =
    useTruncated<HTMLSpanElement>(description);
  const fullPath = pathTruncated ? tooltip : undefined;
  const fullDescription = descriptionTruncated ? description : undefined;
  const fullText =
    fullPath && fullDescription ? (
      <>
        <div>{fullPath}</div>
        <div>{fullDescription}</div>
      </>
    ) : (
      (fullPath ?? fullDescription)
    );
  const row = (
    <label
      className={`ov-viking-bot__interaction-option${checked ? ' ov-viking-bot__interaction-option--selected' : ''}`}
      aria-disabled={disabled || undefined}
    >
      <input
        className="ov-viking-bot__interaction-sr"
        type="radio"
        name={name}
        value={option.value}
        checked={checked}
        disabled={disabled}
        onChange={onSelect}
      />
      <span className="ov-viking-bot__interaction-index" aria-hidden="true">
        {index + 1}
      </span>
      <span className="ov-viking-bot__interaction-option-content">
        <span
          ref={pathRef}
          className={tooltip ? 'ov-viking-bot__interaction-path' : undefined}
        >
          {option.label}
        </span>
        {option.description ? (
          <span
            ref={description ? descriptionRef : undefined}
            className="ov-viking-bot__interaction-description"
          >
            {option.description}
          </span>
        ) : null}
        {option.code ? <code>{option.code}</code> : null}
      </span>
    </label>
  );
  // The action sits outside the label so that activating it does not also select the option.
  const withAction = option.action ? (
    <div className="ov-viking-bot__interaction-option-row">
      {row}
      {option.action}
    </div>
  ) : (
    row
  );
  // The full text is only worth a hint once the row clips it.
  return tooltip ? (
    <Tooltip
      trigger={fullText ? ['hover', 'focus'] : 'hover'}
      escToClose
      content={!active ? null : fullText}
    >
      <div className="ov-viking-bot__interaction-path-option">{withAction}</div>
    </Tooltip>
  ) : (
    withAction
  );
}
