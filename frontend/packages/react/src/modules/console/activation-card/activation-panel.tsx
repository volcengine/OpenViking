import { useEffect, useRef, type ReactNode } from 'react';
import type { Locale } from '../../../shared/locale.js';
import type { ConsoleBotActivation } from '../types.js';
import { useBotActivation } from '../use-bot-activation.js';
import {
  ConsoleActivationCard,
  ConsoleActivationStatus,
} from './activation-card.js';

export type ConsoleActivationErrorPhase =
  'collection-error' | 'load-error' | 'start-error';

export interface ConsoleActivationPanelProps {
  activation?: ConsoleBotActivation;
  enabled?: boolean;
  scopeKey?: string;
  signal?: AbortSignal;
  locale?: Locale;
  actionDisabled?: boolean;
  onBeforeStart?: () => boolean | void;
  onReady?: () => void;
  onError?: (error: unknown, phase: ConsoleActivationErrorPhase) => void;
  actions?: ReactNode;
  media?: ReactNode;
  intro?: ReactNode;
  title?: string;
  description?: string;
}

export function ConsoleActivationPanel({
  activation,
  enabled = true,
  scopeKey,
  signal,
  locale,
  actionDisabled,
  onBeforeStart,
  onReady,
  onError,
  actions,
  media,
  intro,
  title,
  description,
}: ConsoleActivationPanelProps) {
  const { state, start, retry } = useBotActivation({
    activation,
    enabled,
    scopeKey,
    signal,
  });
  const readyScopeRef = useRef<string | symbol | undefined>(undefined);
  const reportedErrorRef = useRef<unknown>(undefined);
  const onReadyRef = useRef(onReady);
  const onErrorRef = useRef(onError);
  onReadyRef.current = onReady;
  onErrorRef.current = onError;

  const isFailed =
    state.status === 'collection-error' ||
    state.status === 'load-error' ||
    state.status === 'start-error';

  useEffect(() => {
    const scopeMarker = scopeKey ?? Symbol.for('default-scope');
    if (state.status !== 'ready') {
      if (readyScopeRef.current === scopeMarker) {
        readyScopeRef.current = undefined;
      }
      return;
    }
    if (readyScopeRef.current === scopeMarker) return;
    readyScopeRef.current = scopeMarker;
    onReadyRef.current?.();
  }, [scopeKey, state.status]);

  useEffect(() => {
    if (!isFailed) return;
    if (reportedErrorRef.current === state.error) return;
    reportedErrorRef.current = state.error;
    onErrorRef.current?.(state.error, state.status);
  }, [isFailed, state]);

  const cardStatus =
    state.status === 'checking' || state.status === 'cancelled'
      ? state.status
      : state.status === 'starting'
        ? 'activating'
        : isFailed
          ? 'error'
          : 'inactive';

  return (
    <>
      <ConsoleActivationStatus
        status={state.status}
        identity={state}
        active={enabled}
        locale={locale}
      />
      {state.status !== 'ready' && state.status !== 'disabled' ? (
        <ConsoleActivationCard
          status={cardStatus}
          locale={locale}
          media={media}
          intro={intro}
          title={title}
          description={description}
          actions={actions}
          actionDisabled={
            actionDisabled &&
            (state.status === 'not-started' || state.status === 'start-error')
          }
          onAction={() => {
            if (
              (state.status === 'not-started' ||
                state.status === 'start-error') &&
              onBeforeStart?.() === false
            ) {
              return;
            }
            if (isFailed) retry();
            else start();
          }}
        />
      ) : null}
    </>
  );
}
