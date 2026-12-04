import { Tooltip } from '@arco-design/web-react';
import { type ReactNode } from 'react';
import { MiddleEllipsisPath } from '../../middle-ellipsis-path/index.js';
import { formatVikingUriLabel } from '../../../shared/path-label.js';
import { useViewActive } from '../../../shared/view-activity.js';
import { useTruncated } from '../interaction/use-truncated.js';

function ConfirmationText({
  text,
  fullText = text,
  tooltipDisabled = false,
}: {
  text: string;
  fullText?: string;
  tooltipDisabled?: boolean;
}) {
  const active = useViewActive();
  const { ref, truncated } = useTruncated<HTMLSpanElement>(text);
  return (
    <Tooltip
      trigger={truncated ? ['hover', 'focus'] : 'hover'}
      escToClose
      content={
        active && truncated ? (
          <span className="ov-viking-bot__confirmation-value-tooltip">
            {fullText}
          </span>
        ) : null
      }
      triggerProps={{ mouseEnterDelay: 0, mouseLeaveDelay: 100 }}
      disabled={tooltipDisabled || !active || !truncated}
    >
      <span
        ref={ref}
        className="ov-viking-bot__confirmation-value-text"
        data-truncated={truncated || undefined}
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Expose the full truncated confirmation value on keyboard focus.
        tabIndex={truncated ? 0 : undefined}
      >
        {text}
      </span>
    </Tooltip>
  );
}

export function ConfirmationValue({
  value,
  tooltipDisabled = false,
}: {
  value: ReactNode;
  tooltipDisabled?: boolean;
}) {
  if (typeof value === 'number' || typeof value === 'bigint') {
    return (
      <ConfirmationText
        text={String(value)}
        tooltipDisabled={tooltipDisabled}
      />
    );
  }
  if (typeof value !== 'string') {
    return value;
  }
  const paths = value.split(/\r?\n/);
  if (!paths.every((path) => path.startsWith('viking://'))) {
    return <ConfirmationText text={value} tooltipDisabled={tooltipDisabled} />;
  }
  if (paths.length === 1) {
    return (
      <MiddleEllipsisPath
        value={formatVikingUriLabel(value)}
        tooltipContent={value}
        isTooltipEnabled={!tooltipDisabled}
        collapseFromEnd
      />
    );
  }
  return (
    <ConfirmationText
      text={paths.map(formatVikingUriLabel).join('\n')}
      fullText={value}
      tooltipDisabled={tooltipDisabled}
    />
  );
}
