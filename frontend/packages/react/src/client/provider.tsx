import {
  useMonitoringBinding,
  MonitoringProvider,
} from '../shared/monitoring/context.js';
import { bindClient } from '../shared/monitoring/client.js';
import type { OpenVikingMonitoringOptions } from './monitoring/types.js';
import { createContext, useContext, useMemo, useRef, useState } from 'react';
import type { QueryClient } from '@tanstack/query-core';
import type { QueryClientInput } from './query-client-input.js';
import {
  createQueryClient,
  OvQueryContext,
  QueryRuntime,
} from './query-client.js';
import {
  defaultConcurrency,
  mergeConcurrency,
  schedulerFor,
  type RequestConcurrency,
} from './request-scheduler.js';
import { createManagedClient } from './managed-client.js';
import { LocaleProvider } from '../shared/locale-context.js';
import { UserRootModeProvider } from '../shared/directory-tree/user-root-context.js';
import type { Locale } from '../shared/locale.js';
import { AnalyticsProvider } from '../shared/analytics/context.js';
import type { OpenVikingAnalyticsOptions } from './analytics/types.js';

import { observeRequestErrors } from './observe-errors.js';
import type { RequestFailure } from './error-events.js';
import { NotificationScope } from '../shared/feedback/notification-scope.js';
import { NotificationScopeContext } from '../shared/feedback/notification-context.js';
import { mergeProviderConfig, type OvProviderBase } from './options.js';
import type { OvClient, OvClientOptions, OvRequestOptions } from './types.js';

type Failure = Omit<RequestFailure, 'id'>;
export type OvRequestErrorHandler = (failure: Failure) => void;

/** Provider 已解析的配置，供嵌套 Provider 继续继承。 */
interface OvClientScope {
  client: OvClient;
  base: OvProviderBase;
  concurrency: RequestConcurrency;
  onRequestError?: OvRequestErrorHandler;
}

const OvClientContext = createContext<OvClientScope | null>(null);

/**
 * {@link OpenVikingProvider} 的属性。请求字段与 {@link OvClientOptions} 同形，另可设置界面语言：
 * 服务地址、身份与作用域、Cookie 策略，都按字段传值。
 * Props of {@link OpenVikingProvider}: request fields follow {@link OvClientOptions},
 * with an optional interface locale.
 * The service address, identity and scope, and the cookie policy are all passed
 * as fields.
 */
type ProviderOptions = Omit<OvClientOptions, 'baseURL'>;
export interface OpenVikingProviderProps extends ProviderOptions {
  /** 服务根地址，子级可继承。浏览器同源访问可省略。Service base URL, optional for same-origin requests. */
  baseUrl?: string;
  /** Optional runtime monitoring receiver. Omitted at the root disables collection. */
  monitoring?: OpenVikingMonitoringOptions | false;
  /** Optional product analytics receiver. Omitted at the root disables collection. */
  analytics?: OpenVikingAnalyticsOptions | false;
  /** 子树格式和布局设置；文案跟随 i18next。Subtree formatting and layout; copy follows i18next. */
  locale?: Locale;
  /** 复用已有查询缓存，通常无需提供。Optional shared query cache. */
  queryClient?: QueryClient | QueryClientInput;
  /** 请求并发配置，默认沿用内置策略。Optional concurrency policy. */
  requestConcurrency?: RequestConcurrency;
  /**
   * 目录树的 user 根展示范围；省略时继承，根 Provider 默认 all。
   * Directory-tree user root mode; inherits or defaults to all at the root.
   */
  userRootMode?: 'all' | 'current';
  /** 共享请求配置的子树。Descendants sharing the client configuration. */
  children?: import('react').ReactNode;
  /**
   * 外部统一请求错误回调。传入后替代内置 RequestErrorFeedback，使宿主可将 SDK
   * 请求失败统一并入自身通知堆叠；未传时保持默认内置通知行为。
   */
  onRequestError?: OvRequestErrorHandler;
}

/**
 * 配置原生区块请求，同源服务可省略地址。
 * Provide shared connection settings for native modules.
 *
 * 向子树下发请求配置与默认语言。模块通过内部的 `useOvClient` 取用，宿主只需在应用根部
 * 配置一次服务地址与身份字段，不必自己组装请求头。
 *
 * 开源版传 `apiKey`、`accountId`、`userId`；商业版由浏览器 Cookie 鉴权，只传
 * `accountId`、`userId`、`resourceId`。`credentials` 默认 `include`，无需显式传入。
 *
 * 嵌套时内层只覆盖自己声明的字段，其余继承外层：外层配好服务地址与凭证后，
 * 内层可以只改 `userId`。显式传空字符串表示清除继承到的值。
 *
 * 不传 `baseUrl` 时按浏览器同源请求。挂载本身不发请求，也不读取浏览器里保存
 * 的凭证。
 *
 * Provides request configuration and a default language to a subtree. Modules read it through the
 * internal `useOvClient`, so a host configures the service address and identity
 * fields once at the application root and never assembles headers itself.
 *
 * The open-source edition passes `apiKey`, `accountId` and `userId`; the
 * commercial edition authenticates with a browser cookie, so it passes
 * `accountId`, `userId` and `resourceId`. `credentials` defaults to `include`
 * and can be omitted.
 *
 * Nesting overrides only the fields the inner Provider declares and inherits the
 * rest, so an outer Provider can own the service address and credential while an
 * inner one changes only `userId`. An explicit empty string clears an inherited
 * value.
 *
 * Without `baseUrl` it targets the browser's own origin. Mounting it sends no
 * request and reads no credential stored in the browser.
 *
 * @example
 * ```tsx
 * import { OpenVikingProvider } from '@openviking/react/client'
 * import { FileBrowser } from '@openviking/react'
 * import '@openviking/react/modules/file-browser/style.css'
 *
 * function Demo() {
 *   return <OpenVikingProvider fetch={fetch}><FileBrowser readOnly /></OpenVikingProvider>
 * }
 * ```
 */
export function OpenVikingProvider({
  baseUrl: baseURL,
  apiKey,
  accountId,
  userId,
  resourceId,
  credentials,
  signal,
  fetch,
  analytics,
  monitoring,
  onRequestError,
  locale,
  children,
  queryClient,
  requestConcurrency,
  userRootMode,
}: OpenVikingProviderProps) {
  const parent = useContext(OvClientContext);
  const inheritedQuery = useContext(OvQueryContext);
  const [internalQuery] = useState(createQueryClient);
  const query = (queryClient ?? inheritedQuery ?? internalQuery) as QueryClient;
  const scheduler = schedulerFor(query);
  const concurrencyKey = JSON.stringify(requestConcurrency);

  const { base: parentBase, concurrency: parentConcurrency } = parent ?? {};
  const connection = useMemo(() => {
    const base = mergeProviderConfig(parentBase, {
      baseURL,
      apiKey,
      accountId,
      userId,
      resourceId,
      credentials,
      signal,
      fetch,
    });

    const concurrency = mergeConcurrency(
      parentConcurrency ?? defaultConcurrency,
      JSON.parse(concurrencyKey ?? '{}') as RequestConcurrency,
    );
    return {
      base,
      concurrency,
      client: createManagedClient(
        {
          ...base.identity,
          baseURL: base.baseURL,
          credentials: base.credentials,
          signal: base.signal,
          // 内层没声明 fetch 时用继承来的那一份，否则内层子树会退回全局 fetch。
          fetch: base.fetch,
        },
        scheduler,
        concurrency,
      ),
    };
  }, [
    parentBase,
    parentConcurrency,
    baseURL,
    apiKey,
    accountId,
    userId,
    resourceId,
    credentials,
    signal,
    fetch,
    scheduler,
    concurrencyKey,
  ]);
  const handler = onRequestError ?? parent?.onRequestError;
  const value = useMemo<OvClientScope>(
    () => ({ ...connection, onRequestError: handler }),
    [connection, handler],
  );

  return (
    <QueryRuntime client={query}>
      <OvClientContext.Provider value={value}>
        <MonitoringProvider monitoring={monitoring}>
          <AnalyticsProvider analytics={analytics}>
            <UserRootModeProvider mode={userRootMode}>
              <LocaleProvider locale={locale}>
                <NotificationScope isolateRequests>
                  {children}
                </NotificationScope>
              </LocaleProvider>
            </UserRootModeProvider>
          </AnalyticsProvider>
        </MonitoringProvider>
      </OvClientContext.Provider>
    </QueryRuntime>
  );
}

/**
 * 读取最近的 Provider 提供的客户端。仅供模块内部使用，不从包入口导出：
 * 调用方不需要知道该发什么请求，也就不会直接用它。
 *
 * Reads the client from the nearest Provider. Internal to modules and not
 * exported from the package: a caller does not need to know which requests to
 * send, so it has no reason to use this directly.
 */
export function useOvClient(
  feedback: 'default' | 'local' = 'default',
): OvClient | null {
  const scope = useContext(OvClientContext);
  const owner = useContext(NotificationScopeContext);
  const binding = useMonitoringBinding();
  const client = scope?.client;
  const signal = scope?.base.signal;
  const externalPublish = scope?.onRequestError;
  const ownerRef = useRef(owner);
  ownerRef.current = owner;
  const externalPublishRef = useRef(externalPublish);
  externalPublishRef.current = externalPublish;
  const hasExternalPublish = Boolean(externalPublish);
  const stableExternalPublish = useMemo(
    () =>
      hasExternalPublish
        ? (failure: Failure) => {
            if (failure.error && typeof failure.error === 'object') {
              ownerRef.current?.errors.reported.add(failure.error);
            }
            externalPublishRef.current?.(failure);
          }
        : undefined,
    [hasExternalPublish],
  );
  const publish = stableExternalPublish ?? owner?.publish;
  return useMemo(() => {
    const observed =
      client && publish && feedback !== 'local'
        ? observeRequestErrors(client, publish, signal)
        : (client ?? null);
    return observed && binding ? bindClient(observed, binding) : observed;
  }, [client, feedback, publish, signal, binding]);
}

export {
  isRequestErrorReported,
  markRequestErrorReported,
} from './request-error-tracking.js';

/** Internal: returns the nearest OpenVikingProvider external error handler if configured. */
export function useExternalRequestErrorHandler() {
  return useContext(OvClientContext)?.onRequestError;
}

/** Internal: whether the nearest OpenVikingProvider delegates request error notifications to the host. */
export function useHasExternalRequestErrorHandler(): boolean {
  return Boolean(useExternalRequestErrorHandler());
}

/** Internal: modules compose their request lifetime with the inherited signal. */
export function useOvSignal(): AbortSignal | undefined {
  return useContext(OvClientContext)?.base.signal;
}

/** Internal identity inheritance for account-scoped principal directories. */
export function useOvIdentity(options?: OvRequestOptions) {
  const base = useContext(OvClientContext)?.base.identity;
  return {
    accountId: options?.accountId ?? base?.accountId,
    userId: options?.userId ?? base?.userId,
  };
}
