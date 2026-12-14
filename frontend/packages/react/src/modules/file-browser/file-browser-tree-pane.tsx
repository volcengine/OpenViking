import { Button } from '@arco-design/web-react';
import {
  displayNameFromUri,
  nameFromUri,
} from '../../shared/directory-tree/rows.js';
import { tagData } from '../../shared/monitoring/data.js';
import { MonitoringFlow } from '../../shared/monitoring/flow-context.js';
import { useRenderErrors } from './file-browser-labels.js';
import { ErrorBoundary } from '../../shared/error-boundary/error-boundary.js';

import { useMemo, type ReactNode, type Ref } from 'react';
import type { Locale } from '../../shared/locale.js';
import { dashboardLabels as resolveDashboardLabels } from './dashboard-labels.js';

import { FileBrowserActionBar } from '../../components/file-browser-action-bar/file-browser-action-bar.js';
import type { FileBrowserActionBarProps } from '../../components/file-browser-action-bar/types.js';
import { FileTree } from '../../components/file-tree/index.js';
import type {
  FileTreeEntryRow,
  FileTreeHandle,
  FileTreeLabels,
  FileTreeProps,
} from '../../components/file-tree/index.js';
import { FileBrowserToolbar } from './file-browser-toolbar.js';
import { WikiBookIcon } from '../../icons/index.js';
import { DashboardIndicator } from './dashboard-indicator.js';
import { fileTypeIcon } from './fs-icon.js';
import type { FileBrowserApi } from './file-browser-state-types.js';
import type { FileBrowserDashboardLabels } from './types.js';

/**
 * 左栏：内置操作栏、搜索行与目录树。
 *
 * 宽度由外层的可拖拽分隔条决定，长名称可横向滚动，看板入口固定在可视区右侧。
 *
 * The left column: the built-in entries, the search row and the tree.
 *
 * The draggable divider sets the width. Long names scroll horizontally while
 * dashboard indicators stay at the visible right edge.
 */
export interface FileBrowserTreePaneProps {
  treeRef?: Ref<FileTreeHandle>;
  treeScrollRef?: Ref<HTMLDivElement>;
  entries: Pick<
    FileBrowserActionBarProps,
    | 'agentConnect'
    | 'agentConnectOpen'
    | 'onAgentConnectOpenChange'
    | 'onConnectAgent'
    | 'onConnectAgentIntent'
    | 'onImportResources'
    | 'renderImportResources'
    | 'labels'
  >;
  locale: Locale;
  dashboardLabels?: FileBrowserDashboardLabels;
  onSearch: () => void;
  onAdvancedSearch: () => void;
  advancedOpen: boolean;
  browser: FileBrowserApi;
  rootUri: string;
  treeLabels: FileTreeLabels | undefined;
  getTreeRowAttributes?: FileTreeProps['getRowAttributes'];
  footer?: ReactNode;
  searchPlaceholder: string;
  advancedLabel: string;
  refreshLabel: string;
  /** 失败态里的重试按钮。Retry button of the failure state. */
  retryLabel: string;
}

function FileBrowserTreePaneContent({
  treeRef,
  treeScrollRef,
  entries,
  locale,
  dashboardLabels,
  onSearch,
  onAdvancedSearch,
  advancedOpen,
  browser,
  rootUri,
  treeLabels,
  getTreeRowAttributes,
  searchPlaceholder,
  advancedLabel,
  refreshLabel,
  retryLabel,
}: FileBrowserTreePaneProps) {
  const rows = useMemo(
    () =>
      browser.rows.map((row) =>
        row.kind === 'entry' ? { ...row, name: nameFromUri(row.uri) } : row,
      ),
    [browser.rows],
  );
  const spans = browser.treeMonitoring.map((operation) => operation.span);
  tagData(spans[0]?.binding, rows, spans);
  return (
    <>
      <FileBrowserActionBar
        {...entries}
        locale={locale}
        className="ov-file-browser__entries"
      />

      <FileBrowserToolbar
        onSearch={onSearch}
        onAdvanced={onAdvancedSearch}
        advancedOpen={advancedOpen}
        refreshing={browser.refreshing}
        canRefresh={browser.isReady}
        placeholder={searchPlaceholder}
        advancedLabel={advancedLabel}
        refreshLabel={refreshLabel}
        onRefresh={() => void browser.actions.refresh()}
      />
      <div ref={treeScrollRef} className="ov-file-browser__tree-scroll">
        {browser.dashboardError ? (
          <div
            className="ov-file-browser__hint ov-file-browser__hint--error"
            aria-live="polite"
          >
            <p>
              {resolveDashboardLabels(dashboardLabels).failed}:{' '}
              {browser.dashboardError.message}
            </p>
            <Button
              size="small"
              type="default"
              htmlType="button"
              onClick={() => void browser.actions.refresh()}
            >
              {retryLabel}
            </Button>
          </div>
        ) : null}
        <FileTree
          ref={treeRef}
          search={false}
          refresh={false}
          locale={locale}
          rows={rows}
          rowTrailingPosition="viewport-end-scroll"
          rootOrder={rootUri === 'viking://' ? 'context' : 'input'}
          selectedId={browser.selectedId}
          isReady={browser.isReady}
          labels={treeLabels}
          getRowAttributes={getTreeRowAttributes}
          renderDirectoryIcon={(row: FileTreeEntryRow) => {
            const dashboard = browser.dashboards.get(row.uri);
            return dashboard?.kind === 'wiki' && dashboard.isRoot ? (
              <WikiBookIcon width={14} height={14} />
            ) : null;
          }}
          renderRowIcon={(row: FileTreeEntryRow) =>
            fileTypeIcon(displayNameFromUri(row.uri))
          }
          renderRowTrailing={(row) => {
            const dashboard = browser.dashboards.get(row.uri);
            return dashboard ? (
              <DashboardIndicator
                dashboard={dashboard}
                locale={locale}
                labels={dashboardLabels}
                onOpen={browser.actions.openDashboard}
              />
            ) : null;
          }}
          onToggleExpand={(row) => void browser.actions.toggleExpand(row)}
          operations={{
            select: browser.actions.select,
            loadMore: browser.actions.loadMore,
            retry: browser.actions.retry,
          }}
        />
      </div>
    </>
  );
}

export function FileBrowserTreePane(props: FileBrowserTreePaneProps) {
  return (
    <MonitoringFlow operation={props.browser.treeMonitoring}>
      <ErrorBoundary
        monitoringRegion="directory"
        message={useRenderErrors().tree}
        locale={props.locale}
        resetKeys={[props.rootUri]}
      >
        <FileBrowserTreePaneContent {...props} />
      </ErrorBoundary>
      {props.footer != null && (
        <div className="ov-file-browser__tree-footer">{props.footer}</div>
      )}
    </MonitoringFlow>
  );
}
