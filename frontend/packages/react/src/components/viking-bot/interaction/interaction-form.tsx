import { useId, useRef, useState, type ReactNode } from 'react';
import { ErrorNotification } from '../../../shared/feedback/error-notification.js';
import { useMessage } from '../../../shared/feedback/use-message.js';
import { useValidationLifetime } from './use-validation-lifetime.js';
import { focusError, focusInvalidAnswer } from './focus-error.js';
import { InteractionActions } from './interaction-actions.js';
import { InteractionHeader } from './interaction-header.js';
import { interactionError } from './directory-state.js';
import {
  validateFields,
  clearChangedErrors,
  clearChangedValidation,
  type FieldErrors,
} from './field-validation.js';
import { InteractionFields } from './interaction-fields.js';
import {
  initialAnswer,
  validateAnswer,
  type FormError,
  type FormRequest,
} from './form-value.js';
import type { InteractionLabels } from './labels.js';
import type { Locale } from '../../../shared/locale.js';
import type {
  VikingBotInteractionProps,
  VikingBotInteractionAnswer,
} from './types.js';

export function InteractionForm({
  request,
  labels,
  locale,
  disabled,
  submitting,
  error,
  fields,
  onSubmit,
  onCancel,
  onPrevious,
  progress,
}: Omit<VikingBotInteractionProps, 'request' | 'labels' | 'locale'> & {
  request: FormRequest;
  labels: InteractionLabels;
  locale: Locale;
  progress?: ReactNode;
}) {
  const id = useId();
  const [showMessage, toastHolder, clearMessages] = useMessage();
  const formRef = useRef<HTMLFormElement>(null);
  const { validationRequest, mounted } = useValidationLifetime();
  const composing = useRef(false);
  const inFlight = useRef(false);
  const [initial] = useState(() => initialAnswer(request));
  const [answer, setAnswer] = useState(initial);
  const [resetCount, setResetCount] = useState(0);
  const [pending, setPending] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [validation, setValidation] = useState<FormError>();
  const [submitError, setSubmitError] = useState<{ cause: unknown }>();
  const busy = Boolean(submitting || pending);
  const blocked = Boolean(disabled || busy);
  const change = (value: VikingBotInteractionAnswer) => {
    if (blocked) return;
    setFieldErrors((errors) => clearChangedErrors(errors, answer, value));
    setAnswer(value);
    clearMessages();
    setValidation((previous) =>
      clearChangedValidation(previous, answer, value),
    );
    setSubmitError(undefined);
  };
  const failure =
    error ??
    (submitError
      ? interactionError(submitError.cause, labels, 'submitFailed')
      : undefined);
  const submit = async () => {
    if (!onSubmit || blocked || inFlight.current || composing.current) return;
    const invalid = validateAnswer(request, answer);
    setValidation(invalid);
    if (invalid || !answer) {
      showMessage('warning', {
        id: 'validation',
        content: invalid ? labels[invalid] : labels.required,
      });
      focusInvalidAnswer(formRef.current, invalid);
      return;
    }
    clearMessages();
    inFlight.current = true;
    setPending(true);
    setSubmitError(undefined);
    try {
      const errors = await validateFields(
        fields,
        answer,
        validationRequest.current.signal,
      );
      if (!mounted.current) return;
      setFieldErrors(errors);
      if (Object.values(errors).some(Boolean)) {
        window.requestAnimationFrame(() => focusError(formRef.current));
        return;
      }
      await onSubmit(answer);
    } catch (cause) {
      if (mounted.current) setSubmitError({ cause });
    } finally {
      inFlight.current = false;
      if (mounted.current) setPending(false);
    }
  };
  return (
    <form
      ref={formRef}
      className="ov-viking-bot__interaction-card"
      aria-labelledby={`${id}-title`}
      aria-busy={busy || undefined}
      noValidate
      onCompositionStart={() => {
        composing.current = true;
      }}
      onCompositionEnd={() => {
        composing.current = false;
      }}
      onKeyDownCapture={(event) => {
        if (
          event.key === 'Enter' &&
          (composing.current ||
            event.nativeEvent.isComposing ||
            event.nativeEvent.keyCode === 229)
        )
          event.preventDefault();
      }}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      {toastHolder}
      <InteractionHeader
        id={`${id}-title`}
        title={
          <>
            {progress}
            {progress ? ' ' : null}
            <span>{request.question ?? labels.title}</span>
          </>
        }
        labels={labels}
        disabled={blocked}
        onCancel={
          onCancel
            ? () => {
                setFieldErrors({});
                setAnswer(initial);
                setValidation(undefined);
                setSubmitError(undefined);
                setResetCount((count) => count + 1);
                onCancel();
              }
            : undefined
        }
      />
      <div className="ov-viking-bot__interaction-fields">
        <InteractionFields
          key={resetCount}
          request={request}
          labels={labels}
          locale={locale}
          id={id}
          answer={answer}
          disabled={blocked}
          validation={validation}
          fields={fields}
          fieldErrors={fieldErrors}
          error={failure}
          onChange={change}
        />
        {failure ? (
          <ErrorNotification
            title={labels.submitFailed}
            error={submitError?.cause}
            identity={error ?? submitError}
          >
            {failure}
          </ErrorNotification>
        ) : null}
      </div>
      <InteractionActions
        labels={labels}
        onPrevious={onPrevious}
        submitDisabled={!onSubmit || Boolean(validateAnswer(request, answer))}
        disabled={blocked}
        submitting={busy}
      />
    </form>
  );
}
