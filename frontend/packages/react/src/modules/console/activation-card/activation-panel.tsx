import { useEffect, useRef, type ReactNode } from 'react';
import type { ConsoleBotActivation } from '../types.js';
import { useBotActivation } from '../use-bot-activation.js';
import {
  ConsoleActivationCard,
  ConsoleActivationStatus,
} from './activation-card.js';

export type ConsoleActivationErrorPhase =
  'collection-error' | 'load-error' | 'start-error';

export interface ConsoleActivationPanelProps {
  /** 更换账号或服务时更新，隔离激活状态。Change when the account or service changes. */
  scopeKey?: string;
  /** 提供 isEligible、getStatus、start。省略视为就绪。Omit for an already available service. */
  activation?: ConsoleBotActivation;
  /** 激活卡标题。Card title. */
  title?: string;
  /** 激活卡说明。Card description. */
  description?: string;
  /** 不发起激活检查。Skip activation checks. */
  activationDisabled?: boolean;
  /** 宿主用于取消请求的信号。Host cancellation signal. */
  signal?: AbortSignal;
  /** 禁用启动操作。Disable the start action. */
  startDisabled?: boolean;
  /** 自定义操作区。Custom activation actions. */
  actions?: ReactNode;
  /** 自定义介绍媒体。Introductory media. */
  media?: ReactNode;
  /** 自定义介绍内容。Introductory content. */
  intro?: ReactNode;
  /** 启动前执行，返回 false 阻止启动。Return false to cancel startup. */
  onBeforeStart?: () => boolean | void;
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
  startDisabled,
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
    enabled: !activationDisabled,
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
        active={!activationDisabled}
      />
      {state.status !== 'ready' && state.status !== 'disabled' ? (
        <ConsoleActivationCard
          status={cardStatus}
          media={media}
          intro={intro}
          title={title}
          description={description}
          actions={actions}
          actionDisabled={
            startDisabled &&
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
