import { withMonitoring } from '../../shared/monitoring/with-monitoring.js';
import { ErrorBoundary } from '../../shared/error-boundary/error-boundary.js';
import { useRenderErrors } from './labels.js';
import { ExperienceDashboardContent } from './experience-dashboard-content.js';
import { ExperienceDashboardPane } from './experience-dashboard-pane.js';
import type { ExperienceDashboardProps } from './types.js';

function Board(props: ExperienceDashboardProps) {
  if (props.source !== undefined) {
    const { source, ...rest } = props;
    return (
      <ExperienceDashboardPane
        {...rest}
        dataSource={source === 'openviking' ? undefined : source}
      />
    );
  }
  if (props.kind === 'directory') {
    const { data, states, ...rest } = props;
    return (
      <ExperienceDashboardContent
        {...rest}
        data={{ experiences: data?.items, total: data?.total }}
        states={
          data === null && !states?.list ? { list: { loading: true } } : states
        }
        page={data?.page}
        pageSize={data?.pageSize}
        hasMore={data?.hasMore}
      />
    );
  }
  return <ExperienceDashboardContent {...props} />;
}

function ExperienceDashboardView(props: ExperienceDashboardProps) {
  const identity =
    props.kind + '|' + props.uri + '|' + (props.source ? 'service' : 'data');
  return (
    <ErrorBoundary
      fallback={props.slots?.errorFallback}
      message={useRenderErrors().dashboard}
      resetKeys={[identity]}
    >
      <Board key={identity} {...props} />
    </ErrorBoundary>
  );
}

// Embedded queries carry the browser refresh generation and local monitoring scope.
function EmbeddedView(
  props: import('react').ComponentProps<typeof ExperienceDashboardPane>,
) {
  return (
    <ErrorBoundary
      message={useRenderErrors().dashboard}
      resetKeys={[props.uri, props.dataSource, props.refreshGeneration]}
    >
      <ExperienceDashboardPane {...props} />
    </ErrorBoundary>
  );
}
export const EmbeddedExperienceDashboard = withMonitoring(
  EmbeddedView,
  'ExperienceDashboard',
);

/**
 * 经验目录与详情。data 只展示，source 按需取数。导航交给宿主。
 * Pass data to render locally or source to load on demand.
 * @example
 * ```tsx
 * import { ExperienceDashboard } from '@openviking/react/modules/experience-dashboard'
 * import '@openviking/react/modules/experience-dashboard/style.css'
 *
 * function Demo() {
 *   return <ExperienceDashboard kind="directory" uri="viking://resources" data={{ items: [{ uri: 'viking://resources/demo.md', name: 'Demo' }] }} onOpenUri={uri => console.log(uri)} />
 * }
 * ```
 */
export const ExperienceDashboard = withMonitoring(
  ExperienceDashboardView,
  'ExperienceDashboard',
);
