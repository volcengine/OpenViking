import { MonitoringFlow } from '../../shared/monitoring/flow-context.js';
import { useRenderErrors } from './file-browser-labels.js';
import { ErrorBoundary } from '../../shared/error-boundary/error-boundary.js';
import {
  BreadcrumbContinuity,
  useBreadcrumbContinuity,
} from '../../components/file-preview/file-preview-breadcrumb-continuity.js';
import { useOvClient } from '../../client/provider.js';
import { scopeKeyOf } from '../../shared/request/fs-scope.js';
import { FileBrowserPreviewPaneContent } from './file-browser-preview-pane-content.js';
import { useWikiDirectoryRepair } from './use-wiki-directory-repair.js';
import { WikiSaveNotification } from './wiki-save-notification.js';

export function FileBrowserPreviewPane(
  props: Parameters<typeof FileBrowserPreviewPaneContent>[0],
) {
  const { browser, locale, requestOptions, rootUri } = props;
  const client = useOvClient();
  const scope = scopeKeyOf(client, requestOptions, rootUri);
  const key = JSON.stringify([scope, browser.currentUri]);
  const breadcrumb = useBreadcrumbContinuity(scope, browser.currentUri);
  const { repairFile, takeRepair, toastHolder } = useWikiDirectoryRepair({
    browser,
    checkWrite: props.permissions.checkWrite,
    scope,
    locale,
    enabled: !props.readOnly && props.previewActions?.edit !== false,
  });
  return (
    <MonitoringFlow operation={browser.previewMonitoring}>
      <WikiSaveNotification
        feedback={browser.wikiSaveFeedback}
        locale={locale}
      />
      <ErrorBoundary
        monitoringRegion="preview"
        message={useRenderErrors(props.locale).preview}
        locale={props.locale}
        resetKeys={[props.browser.currentUri]}
      >
        <BreadcrumbContinuity.Provider value={breadcrumb}>
          <FileBrowserPreviewPaneContent
            key={key}
            {...props}
            repairFile={repairFile}
            takeDirectoryRepair={takeRepair}
          />
        </BreadcrumbContinuity.Provider>
      </ErrorBoundary>
      {toastHolder}
    </MonitoringFlow>
  );
}
