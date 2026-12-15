import type { Ref } from 'react';
import { withMonitoring } from '../../shared/monitoring/with-monitoring.js';
import { NotificationScope } from '../../shared/feedback/notification-scope.js';
import { useRenderErrors } from './file-browser-labels.js';
import { ErrorBoundary } from '../../shared/error-boundary/error-boundary.js';
import { FileBrowserContent } from './file-browser-content.js';
import type {
  FileBrowserComponent,
  FileBrowserHandle,
  FileBrowserProps,
} from './types.js';

const FileBrowserView: FileBrowserComponent = function FileBrowser({
  ref,
  ...props
}: FileBrowserProps & { ref?: Ref<FileBrowserHandle> }) {
  const { slots, ...contentProps } = props;
  return (
    <ErrorBoundary
      fallback={slots?.errorFallback}
      message={useRenderErrors().browser}
      locale={props.locale}
      resetKeys={[props.rootUri, props.uri]}
    >
      <NotificationScope locale={props.locale} isolateRequests>
        <FileBrowserContent {...contentProps} slots={slots} ref={ref} />
      </NotificationScope>
    </ErrorBoundary>
  );
};

/**
 * 浏览与预览。通过 OpenVikingProvider 设置服务和身份，给容器留出高度。初次展开用 defaultExpandedPathUri，后续定位用 uri。
 * Configure the service once in OpenVikingProvider. Omit uri for local navigation or pass null to clear.
 *
 * @example
 * ```tsx
 * import { OpenVikingProvider } from '@openviking/react/client'
 * import { FileBrowser } from '@openviking/react/modules/file-browser'
 * import '@openviking/react/modules/file-browser/style.css'
 *
 * function Demo() {
 *   return <OpenVikingProvider fetch={fetch}>
 *     <div style={{ height: 440 }}><FileBrowser readOnly /></div>
 *   </OpenVikingProvider>
 * }
 * ```
 */
export const FileBrowser = withMonitoring(FileBrowserView, 'FileBrowser');
