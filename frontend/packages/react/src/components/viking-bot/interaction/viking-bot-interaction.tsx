import { useTrack } from '../../../shared/analytics/use-track.js';
import { LocaleProvider, useLocale } from '../../../shared/locale-context.js';
import { TargetInteraction } from './target-interaction.js';
import { CustomInteraction } from './custom-interaction.js';
import { InteractionSteps } from './interaction-steps.js';
import { InteractionForm } from './interaction-form.js';
import { resolveInteractionLabels } from './labels.js';
import type {
  VikingBotInteractionProps,
  VikingBotInteractionAnswer,
} from './types.js';

/** A host-owned question rendered with the library's form controls. */
export function VikingBotInteractionView({
  request,
  requestKey,
  className,
  index = 0,
  total = 1,
  locale: localeProp,
  labels: overrides,
  ...props
}: VikingBotInteractionProps) {
  const track = useTrack();
  const events = {
    onSubmit:
      props.onSubmit &&
      ((answer: VikingBotInteractionAnswer) => {
        track('viking_bot_interaction_submit');
        return props.onSubmit?.(answer);
      }),
    onCancel: props.onCancel
      ? () => {
          track('viking_bot_interaction_cancel');
          props.onCancel?.();
        }
      : undefined,
  };
  const locale = useLocale(localeProp);
  const labels = resolveInteractionLabels(overrides);
  // A steps request owns its previous button; the host's applies to single cards.
  const { onPrevious, ...rest } = props;
  if (request.kind === 'steps')
    return (
      <LocaleProvider locale={locale}>
        <InteractionSteps
          key={JSON.stringify([request.kind, requestKey])}
          {...rest}
          request={request}
          className={className}
          locale={locale}
          labels={labels}
        />
      </LocaleProvider>
    );
  const progress =
    total > 1 ? (
      <span className="ov-viking-bot__interaction-progress" aria-current="step">
        {labels.progress(index, total)}
      </span>
    ) : undefined;
  return (
    <LocaleProvider locale={locale}>
      <section
        className={['ov-viking-bot__interaction', className]
          .filter(Boolean)
          .join(' ')}
        aria-label={labels.title}
        aria-busy={props.submitting || undefined}
      >
        {request.kind === 'custom' || request.kind === 'target'
          ? progress
          : null}
        {request.kind === 'custom' ? (
          <CustomInteraction
            key={JSON.stringify([request.kind, requestKey ?? index])}
            {...rest}
            {...events}
            onPrevious={onPrevious}
            request={request}
            labels={labels}
            locale={locale}
          />
        ) : request.kind === 'target' ? (
          <TargetInteraction
            key={JSON.stringify([request.kind, requestKey ?? index])}
            {...rest}
            {...events}
            onPrevious={onPrevious}
            request={request}
            labels={labels}
            locale={locale}
          />
        ) : (
          <InteractionForm
            key={JSON.stringify([request.kind, requestKey ?? index])}
            {...rest}
            {...events}
            onPrevious={onPrevious}
            request={request}
            locale={locale}
            labels={labels}
            progress={progress}
          />
        )}
      </section>
    </LocaleProvider>
  );
}
