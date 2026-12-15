import type { Ref } from 'react';
import { withMonitoring } from '../../shared/monitoring/with-monitoring.js';
import { NotificationScope } from '../../shared/feedback/notification-scope.js';
import { useRenderErrors } from './file-preview-labels.js';
import { ErrorBoundary } from '../../shared/error-boundary/error-boundary.js';
import { FilePreviewContent } from './file-preview-content.js';
import type {
  FilePreviewComponent,
  FilePreviewHandle,
  FilePreviewProps,
} from './types.js';

const FilePreviewView: FilePreviewComponent = function FilePreview({
  ref,
  ...props
}: FilePreviewProps & { ref?: Ref<FilePreviewHandle> }) {
  const { slots, ...contentProps } = props;
  return (
    <ErrorBoundary
      fallback={slots?.errorFallback}
      message={useRenderErrors().preview}
      locale={props.locale}
      resetKeys={[props.activeKey, ...props.tabs.map((tab) => tab.key)]}
    >
      <NotificationScope locale={props.locale}>
        <FilePreviewContent {...contentProps} ref={ref} />
      </NotificationScope>
    </ErrorBoundary>
  );
};

/**
 * 单个文件只需一个页签。提供文件名并按来源设置 content、file 或可访问的 url。
 * Supply tabs, not a service. Use a stable key for each file.
 *
 * @example
 * ```tsx
 * import { FilePreview } from '@openviking/react/components/file-preview'
 * import '@openviking/react/components/file-preview/style.css'
 *
 * function Demo() {
 *   return <FilePreview tabs={[{ key: 'readme', kind: 'file', source: { fileName: 'notes.txt', content: 'Demo' } }]} />
 * }
 * ```
 */
export const FilePreview = withMonitoring(FilePreviewView, 'FilePreview');
