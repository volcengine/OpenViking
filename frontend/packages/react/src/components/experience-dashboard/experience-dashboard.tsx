import { withMonitoring } from '../../shared/monitoring/with-monitoring.js';
import { ErrorBoundary } from '../../shared/error-boundary/error-boundary.js';
import { useRenderErrors } from './labels.js';
import { ExperienceDashboardContent } from './experience-dashboard-content.js';
import type { ExperienceDashboardProps } from './types.js';

function ExperienceDashboardView(props: ExperienceDashboardProps) {
  const { slots, ...contentProps } = props;
  return (
    <ErrorBoundary
      fallback={slots?.errorFallback}
      message={useRenderErrors().dashboard}
      locale={props.locale}
      resetKeys={[props.uri]}
    >
      <ExperienceDashboardContent
        key={props.uri}
        {...contentProps}
        slots={slots}
      />
    </ErrorBoundary>
  );
}

/**
 * 展示经验目录或文件。先提供 data，跳转由 onOpenUri 处理。按需接入分页、轨迹与追加加载。
 * Supply the data for a directory or file. The URI alone does not load it.
 *
 * @example
 * ```tsx
 * import { ExperienceDashboard } from '@openviking/react/components/experience-dashboard'
 * import '@openviking/react/components/experience-dashboard/style.css'
 *
 * function Demo() {
 *   return <ExperienceDashboard kind="directory" uri="viking://resources" data={{ experiences: [{ uri: 'viking://resources/demo.md', name: 'Demo' }] }} onOpenUri={uri => console.log(uri)} />
 * }
 * ```
 */
export const ExperienceDashboard = withMonitoring(
  ExperienceDashboardView,
  'ExperienceDashboard',
);
