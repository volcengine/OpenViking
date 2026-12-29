import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type {
  ConsoleBotActivation,
  ConsoleBotActivationStatus,
} from './types.js';

export type BotActivationState =
  | {
      status:
        | ConsoleBotActivationStatus
        | 'disabled'
        | 'checking'
        | 'cancelled'
        | 'starting';
    }
  | { status: 'collection-error'; error: unknown }
  | { status: 'load-error'; error: unknown }
  | { status: 'start-error'; error: unknown };

function createBotActivation({
  activation,
  enabled,
  signal: scopeSignal,
}: {
  activation?: ConsoleBotActivation;
  enabled: boolean;
  signal?: AbortSignal;
}) {
  const initialState = activation?.initialState;
  let state: BotActivationState;
  if (!enabled) state = { status: 'disabled' };
  else if (!activation) state = { status: 'ready' };
  else if (scopeSignal?.aborted) state = { status: 'cancelled' };
  else if (initialState?.status === 'error') {
    state = { status: 'load-error', error: initialState.error };
  } else state = { status: initialState?.status ?? 'checking' };
  let active = false;
  let request: AbortController | undefined;
  const listeners = new Set<() => void>();
  const update = (next: BotActivationState) => {
    state = next;
    listeners.forEach((listener) => listener());
  };

  async function run(operation: 'load' | 'start' | 'retry-start') {
    if (!active || !activation || request || scopeSignal?.aborted) return;
    const controller = new AbortController();
    request = controller;
    const signal = scopeSignal
      ? AbortSignal.any([scopeSignal, controller.signal])
      : controller.signal;
    const current = () => active && request === controller && !signal.aborted;
    let failure: 'collection-error' | 'start-error' | 'load-error' =
      'collection-error';
    const readStatus = async () => {
      failure = 'collection-error';
      update({ status: 'checking' });
      signal.throwIfAborted();
      const eligible = await activation.isEligible(signal);
      signal.throwIfAborted();
      failure = 'load-error';
      return eligible === true ? activation.getStatus(signal) : 'disabled';
    };
    try {
      if (operation === 'retry-start') {
        // A rejected response may still have started the bot on the backend.
        const status = await readStatus();
        if (!current()) return;
        if (status !== 'not-started') {
          update({ status });
          return;
        }
      }
      if (operation !== 'load') {
        failure = 'start-error';
        update({ status: 'starting' });
        signal.throwIfAborted();
        await activation.start(signal);
        if (!current()) return;
      }
      const status = await readStatus();
      if (current()) update({ status });
    } catch (error) {
      if (current()) update({ status: failure, error });
    } finally {
      if (request === controller) request = undefined;
    }
  }

  function cancel() {
    request?.abort();
    request = undefined;
  }

  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    getSnapshot: () => state,
    connect() {
      if (!enabled || !activation) return;
      active = true;
      const suspend = () => {
        cancel();
        // Cancellation invalidates this scope, not the library's eligibility.
        // Show a settled cancellation notice until the host supplies a fresh signal.
        update({ status: 'cancelled' });
      };
      if (scopeSignal?.aborted) suspend();
      else {
        scopeSignal?.addEventListener('abort', suspend, { once: true });
        // A disconnected store retains its pending state even after cleanup
        // aborts the request. Recheck the server without issuing another start.
        if (
          !initialState ||
          state.status === 'starting' ||
          state.status === 'checking'
        ) {
          void run('load');
        }
      }
      return () => {
        active = false;
        scopeSignal?.removeEventListener('abort', suspend);
        cancel();
      };
    },
    start: () => {
      if (state.status === 'not-started') void run('start');
    },
    retry: () => {
      if (state.status === 'start-error') void run('retry-start');
      else if (
        state.status === 'load-error' ||
        state.status === 'collection-error'
      )
        void run('load');
    },
  };
}

export function useBotActivation({
  activation,
  enabled,
  scopeKey,
  signal,
}: {
  activation?: ConsoleBotActivation;
  enabled: boolean;
  scopeKey?: string;
  signal?: AbortSignal;
}) {
  const hasActivation = Boolean(activation);
  const isEligible = activation?.isEligible;
  const getStatus = activation?.getStatus;
  const start = activation?.start;
  const initialStatus = activation?.initialState?.status;
  const initialError =
    activation?.initialState?.status === 'error'
      ? activation.initialState.error
      : undefined;
  const lifecycle = useMemo(() => {
    // A host can change identity behind stable request callbacks, or pass a new
    // activation wrapper / equal inline initialState when render-only fields
    // (`media`, `startDisabled`, `onBeforeStart`) change; only recreate the
    // state machine when lifecycle inputs meaningfully change.
    void scopeKey;
    const initialState: ConsoleBotActivation['initialState'] =
      initialStatus === 'error'
        ? { status: 'error', error: initialError }
        : initialStatus
          ? { status: initialStatus }
          : undefined;
    const lifecycleActivation = hasActivation
      ? ({
          isEligible,
          getStatus,
          start,
          initialState,
        } as ConsoleBotActivation)
      : undefined;
    return createBotActivation({
      activation: lifecycleActivation,
      enabled,
      signal,
    });
  }, [
    hasActivation,
    isEligible,
    getStatus,
    start,
    initialStatus,
    initialError,
    enabled,
    scopeKey,
    signal,
  ]);
  // Synchronize the current provider's activation status after mount and scope
  // changes, which may occur without a click. Cleanup aborts requests from the
  // previous scope so late responses cannot enable its replacement.
  useEffect(() => lifecycle.connect(), [lifecycle]);
  const state = useSyncExternalStore(
    lifecycle.subscribe,
    lifecycle.getSnapshot,
  );
  return { state, start: lifecycle.start, retry: lifecycle.retry };
}
