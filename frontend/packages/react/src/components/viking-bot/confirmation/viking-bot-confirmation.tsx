import { getBuiltInLabels } from './built-in-labels.js';
import { Button } from '@arco-design/web-react';
import { useId } from 'react';
import { useLocale } from '../../../shared/locale-context.js';
import { type Locale, mergeLabels } from '../../../shared/locale.js';
import { VikingBotInteraction } from '../interaction/interaction-boundary.js';
import { InteractionHeader } from '../interaction/interaction-header.js';
import { resolveInteractionLabels } from '../interaction/labels.js';
import { ConfirmationValue } from './confirmation-value.js';
import type {
  VikingBotInteractionProps,
  VikingBotInteractionContentSlotProps,
} from '../interaction/types.js';
import type {
  VikingBotConfirmationLabels,
  VikingBotConfirmationProps,
} from './types.js';

type ConfirmationFormProps = Pick<
  VikingBotConfirmationProps,
  'title' | 'rows' | 'onEdit' | 'onConfirm' | 'onCancel'
>;

function ConfirmationForm({
  context,
  title,
  rows,
  labels,
  onEdit,
  onConfirm,
  onCancel,
}: ConfirmationFormProps & {
  context: VikingBotInteractionContentSlotProps;
  labels: VikingBotConfirmationLabels;
}) {
  const titleId = useId();
  return (
    <form
      className="ov-viking-bot__interaction-card ov-viking-bot__confirmation"
      aria-labelledby={titleId}
      aria-busy={context.submitting || undefined}
      onSubmit={(event) => {
        event.preventDefault();
        if (onConfirm) void context.submit(undefined);
      }}
    >
      <InteractionHeader
        id={titleId}
        title={title ?? labels.title}
        labels={resolveInteractionLabels()}
        disabled={Boolean(context.disabled)}
        onCancel={onCancel ? context.cancel : undefined}
      />
      <dl className="ov-viking-bot__confirmation-values">
        {rows.map((row, index) => (
          <div key={index}>
            <dt>{row.label}</dt>
            <dd>
              <ConfirmationValue value={row.value} />
            </dd>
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
  onCancel,
  ...props
}: VikingBotConfirmationProps & { locale: Locale }): VikingBotInteractionProps {
  const labels = mergeLabels(getBuiltInLabels(), overrides);
  return {
    ...props,
    locale,
    labels: { title: labels.title, submitFailed: labels.submitFailed },
    onSubmit: onConfirm,
    onCancel,
    request: {
      kind: 'custom',
      slots: {
        content: (context) => (
          <ConfirmationForm
            {...{ title, rows, labels, onEdit, onConfirm, onCancel }}
            context={
              onConfirm
                ? context
                : {
                    ...context,
                    disabled: Boolean(props.disabled || props.submitting),
                  }
            }
          />
        ),
      },
    },
  };
}

/**
 * 展示摘要。缺 onConfirm 时不能提交，编辑和取消可独立提供。
 * Confirm a summary with optional edit and cancel actions.
 *
 * @example
 * ```tsx
 * import { VikingBotConfirmation } from '@openviking/react/components/viking-bot/interaction'
 * import '@openviking/react/components/viking-bot/interaction/style.css'
 *
 * function Demo() {
 *   return <VikingBotConfirmation rows={[{ label: 'File', value: 'a.txt' }]} onConfirm={() => console.log('confirm')} />
 * }
 * ```
 */
export function VikingBotConfirmation({
  locale: localeProp,
  ...props
}: VikingBotConfirmationProps) {
  const locale = useLocale(localeProp);
  return (
    <VikingBotInteraction {...confirmationInteraction({ ...props, locale })} />
  );
}
