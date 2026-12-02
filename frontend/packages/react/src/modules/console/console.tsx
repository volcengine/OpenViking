import { withMonitoring } from '../../shared/monitoring/with-monitoring.js';
import { NotificationScope } from '../../shared/feedback/notification-scope.js';
import { useRenderErrors } from './labels.js';
import { ErrorBoundary } from '../../shared/error-boundary/error-boundary.js';
import {
  TaskTrackingProvider,
  useTaskTrackerContext,
} from '../../shared/task-tracking/context.js';
import type { ConsoleProps } from './types.js';
import { ConsoleView } from './console-view.js';

function ConsoleMonitoredView(props: ConsoleProps) {
  return (
    <ErrorBoundary
      fallback={props.slots?.errorFallback}
      message={useRenderErrors(props.locale).console}
      locale={props.locale}
      resetKeys={[props.scopeKey]}
    >
      <ConsoleTracking {...props}>
        <NotificationScope locale={props.locale} isolateRequests>
          <ConsoleView {...props} />
        </NotificationScope>
      </ConsoleTracking>
    </ErrorBoundary>
  );
}

/**
 * 页面级已有调度中心时复用它，避免出现两个 tracker 各轮询一遍、同一条通知渲染两处。
 * 没有外层调度时才自建，保持 Console 单独使用也能工作。
 *
 * Reuses a page-level scheduler when one exists, so two trackers never poll the same tasks
 * or render one notice twice. Creates its own only when nothing outer provides one, which
 * keeps a standalone Console working.
 */
function ConsoleTracking({
  children,
  ...props
}: ConsoleProps & { children: React.ReactNode }) {
  const inherited = useTaskTrackerContext();
  if (inherited) return <>{children}</>;
  return (
    <TaskTrackingProvider service={props.taskService}>
      {children}
    </TaskTrackingProvider>
  );
}

export const Console = withMonitoring(ConsoleMonitoredView, 'Console');
