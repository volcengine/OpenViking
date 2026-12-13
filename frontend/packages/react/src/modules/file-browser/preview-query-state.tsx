import { Button } from '@arco-design/web-react';
import {
  ErrorNotification,
  errorMessage,
} from '../../shared/feedback/error-notification.js';
import type { Locale } from '../../shared/locale.js';
import { IconLoading } from '@arco-design/web-react/icon/index.js';

import type { DashboardQuery } from './use-dashboard-query.js';
import type { FileBrowserWorkflowLabels } from './preview-workflow-types.js';

export function PreviewQueryState<T>({
  query,
  text,
  showLoading = true,
}: {
  query: DashboardQuery<T>;
  showLoading?: boolean;
  text: { loading: string; retry: string } & Pick<
    FileBrowserWorkflowLabels,
    'failed'
  >;
}) {
  return query.error ? (
    <p role="alert">
      {text.failed} {query.error.message}{' '}
      <Button size="small" onClick={query.retry}>
        {text.retry}
      </Button>
    </p>
  ) : query.loading && showLoading ? (
    <PreviewLoading label={text.loading} />
  ) : null;
}
export function PreviewMutationError({
  error,
  title,
  locale,
}: {
  error?: unknown;
  title: string;
  locale?: Locale;
}) {
  return error === undefined ? null : (
    <ErrorNotification
      title={title}
      identity={error}
      error={error}
      locale={locale}
    >
      {errorMessage(error)}
    </ErrorNotification>
  );
}
export function PreviewLoading({ label }: { label: string }) {
  return (
    <div
      className="ov-file-browser-workflow__loading"
      role="status"
      aria-busy="true"
      aria-label={label}
    >
      <IconLoading />
    </div>
  );
}
