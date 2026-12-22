import { useEffect, useRef, type ReactNode } from 'react';
import type { ConsoleBotActivation } from '../types.js';
import { useBotActivation } from '../use-bot-activation.js';
import {
  ConsoleActivationCard,
  ConsoleActivationStatus,
} from './activation-card.js';

export type ConsoleActivationErrorPhase =
  'collection-error' | 'load-error' | 'start-error';

export interface ConsoleActivationPanelSlots {
  /** 自定义操作区。Custom activation actions. */
  actions?: ReactNode;
}

export interface ConsoleActivationPanelProps {
  /** 更换账号或服务时更新，隔离激活状态。Change when the account or service changes. */
  scopeKey?: string;
  /** 提供 isEligible、getStatus、start，及可选 startDisabled、onBeforeStart、media。省略视为就绪。Omit for an already available service. */
  activation?: ConsoleBotActivation;
  /** 不发起激活检查。Skip activation checks. */
  activationDisabled?: boolean;
  /** 宿主用于取消请求的信号。Host cancellation signal. */
  signal?: AbortSignal;
  /** 自定义操作区插槽。Custom action slot. */
  slots?: ConsoleActivationPanelSlots;
  /** 当前作用域可用时通知宿主。Called when this scope becomes ready. */
  onReady?: () => void;
  /** 接收错误及其发生阶段。Receives the error and failing phase. */
  onError?: (error: unknown, phase: ConsoleActivationErrorPhase) => void;
}

/**
 * 独立使用时传入稳定的 activation。省略时按已就绪处理，宿主负责资格与启动。
 * Use a stable activation service. Omitting it implies readiness.
 *
 * @example
 * ```tsx
 * import { useMemo } from 'react'
 * import { ConsoleActivationPanel } from '@openviking/react/modules/console'
 * import '@openviking/react/modules/console/activation-card/style.css'
 *
 * function Demo() {
 *   const activation = useMemo(() => {
 *     let ready = false
 *     return { async isEligible() { return true }, async getStatus() { return ready ? 'ready' as const : 'not-started' as const }, async start() { ready = true } }
 *   }, [])
 *   return <ConsoleActivationPanel activation={activation} onReady={() => console.log('ready')} />
 * }
 * ```
 */
export function ConsoleActivationPanel({
  activation,
  activationDisabled = false,
  scopeKey,
  signal,
  slots,
  onReady,
  onError,
}: ConsoleActivationPanelProps) {
  const { state, start, retry } = useBotActivation({
    activation,
    enabled: !activationDisabled,
    scopeKey,
    signal,
  });
  const readyScopeRef = useRef<{ key?: string } | undefined>(undefined);
  const reportedFailure = useRef<typeof state | undefined>(undefined);

  const isFailed =
    state.status === 'collection-error' ||
    state.status === 'load-error' ||
    state.status === 'start-error';

  useEffect(() => {
    if (state.status !== 'ready') {
      readyScopeRef.current = undefined;
      return;
    }
    if (readyScopeRef.current && readyScopeRef.current.key === scopeKey) return;
    readyScopeRef.current = { key: scopeKey };
    onReady?.();
  }, [scopeKey, state.status, onReady]);

  useEffect(() => {
    // A retry can reject with the same value, including undefined. Deduplicate
    // effect replays of one failure, never distinct attempts or scopes.
    if (!isFailed || reportedFailure.current === state) return;
    reportedFailure.current = state;
    onError?.(state.error, state.status);
  }, [isFailed, state, onError]);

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
        active={!activationDisabled}
      />
      {state.status !== 'ready' && state.status !== 'disabled' ? (
        <ConsoleActivationCard
          status={cardStatus}
          media={activation?.media}
          actions={slots?.actions}
          actionDisabled={
            activation?.startDisabled &&
            (state.status === 'not-started' || state.status === 'start-error')
          }
          onAction={() => {
            if (
              (state.status === 'not-started' ||
                state.status === 'start-error') &&
              activation?.onBeforeStart?.() === false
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
