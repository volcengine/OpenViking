import { getBuiltInLabels } from './built-in-labels.js';
import { Button, Tooltip } from '@arco-design/web-react';
import { useId, type ReactNode } from 'react';
import { useLocale } from '../../../shared/locale-context.js';
import { type Locale, mergeLabels } from '../../../shared/locale.js';

import { MiddleEllipsisPath } from '../../middle-ellipsis-path/index.js';
import { formatVikingUriLabel } from '../../../shared/path-label.js';
import { useViewActive } from '../../../shared/view-activity.js';
import { VikingBotInteraction } from '../interaction/interaction-boundary.js';
import { useTruncated } from '../interaction/use-truncated.js';
import type {
  VikingBotInteractionProps,
  VikingBotInteractionRenderContext,
} from '../interaction/types.js';
import type {
  VikingBotConfirmationLabels,
  VikingBotConfirmationProps,
} from './types.js';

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
        tabIndex={truncated ? 0 : undefined}
      >
        {text}
      </span>
    </Tooltip>
  );
}

function ConfirmationValue({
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

type ConfirmationFormProps = Pick<
  VikingBotConfirmationProps,
  'title' | 'rows' | 'onEdit' | 'onConfirm'
>;

function ConfirmationForm({
  context,
  title,
  rows,
  labels,
  onEdit,
  onConfirm,
}: ConfirmationFormProps & {
  context: VikingBotInteractionRenderContext;
  labels: VikingBotConfirmationLabels;
}) {
  const titleId = useId();
  const active = useViewActive();
  return (
    <form
      className="ov-viking-bot__interaction-card ov-viking-bot__confirmation"
      aria-labelledby={titleId}
      aria-busy={context.submitting || undefined}
      onSubmit={(event) => {
        event.preventDefault();
        void context.submit(undefined);
      }}
    >
      <h3 id={titleId} className="ov-viking-bot__interaction-title">
        {title ?? labels.title}
      </h3>
      <dl className="ov-viking-bot__confirmation-values">
        {rows.map((row, index) => (
          <div key={index}>
            <dt>{row.label}</dt>
            <Tooltip
              content={active ? row.value : null}
              position="top"
              trigger={['hover', 'focus']}
              escToClose
              triggerProps={{ mouseEnterDelay: 0, mouseLeaveDelay: 100 }}
              disabled={!active || row.value == null || row.value === ''}
              className="ov-viking-bot__confirmation-tooltip"
            >
              <dd>
                <ConfirmationValue value={row.value} tooltipDisabled />
              </dd>
            </Tooltip>
          </div>
        ))}
      </dl>
      <div className="ov-viking-bot__interaction-footer">
        {onEdit && (
          <Button
            type="outline"
            disabled={context.disabled}
            onClick={() => {
              context.clearError();
              onEdit();
            }}
          >
            {labels.edit}
          </Button>
        )}
        <Button
          type="primary"
          htmlType="submit"
          disabled={context.disabled || !onConfirm}
          loading={context.submitting}
        >
          {labels.confirm}
        </Button>
      </div>
    </form>
  );
}

export function confirmationInteraction({
  title,
  rows,
  locale,
  labels: overrides,
  onEdit,
  onConfirm,
  ...props
}: VikingBotConfirmationProps & { locale: Locale }): VikingBotInteractionProps {
  const labels = mergeLabels(getBuiltInLabels(), overrides);
  return {
    ...props,
    locale,
    labels: { title: labels.title, submitFailed: labels.submitFailed },
    onSubmit: onConfirm,
    request: {
      kind: 'custom',
      render: (context) => (
        <ConfirmationForm
          {...{ context, title, rows, labels, onEdit, onConfirm }}
        />
      ),
    },
  };
}

/** Display explicit configuration rows and report the host's edit/confirm actions. */
export function VikingBotConfirmation({
  locale: localeProp,
  ...props
}: VikingBotConfirmationProps) {
  const locale = useLocale(localeProp);
  return (
    <VikingBotInteraction {...confirmationInteraction({ ...props, locale })} />
  );
}
