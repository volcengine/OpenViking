import { useExposureRef } from '../../shared/analytics/use-exposure.js';
import { LocaleProvider, useLocale } from '../../shared/locale-context.js';
import { getI18nRevision } from '../../i18n/instance.js';
import { forwardRef, useCallback, useEffect, useMemo, useRef } from 'react';

import type { FilePreviewHandle } from '../../components/file-preview/index.js';
import { FileBrowserPreviewPane } from './file-browser-preview-pane.js';
import { FileBrowserTreePane } from './file-browser-tree-pane.js';
import { FileBrowserTreePanel } from './file-browser-tree-panel.js';
import { FileBrowserSearch } from './file-browser-search.js';
import { resolveLabels, resolvePaneLabels } from './file-browser-labels.js';
import { useFileBrowserLayout } from './use-file-browser-layout.js';
import { useFileBrowserSearchDialog } from './use-file-browser-search-dialog.js';
import { useFileBrowser } from './use-file-browser.js';
import { usePackImportPicker } from './use-pack-import-picker.js';
import { useFileBrowserHandle } from './use-file-browser-handle.js';
import { useFileBrowserUri } from './use-file-browser-uri.js';
import { fileBrowserDomProps } from './file-browser-dom-props.js';
import type {
  FileBrowserComponent,
  FileBrowserHandle,
  FileBrowserProps,
} from './types.js';

/**
 * 文件浏览模块的组合视图：左侧目录树（操作栏、搜索行、树），
 * 右侧详情区（面包屑、标题行、正文、底部元信息）。两栏之间有一条可拖拽的
 * 分隔条，拖动改树宽；取数与联动都在 {@link useFileBrowser} 里，这里只组装
 * 视图。
 *
 * The file browser module's composite view: the tree
 * on the left (action bar, search row, tree) and the detail pane on the right
 * (breadcrumb, header, body, footer). A draggable divider between them resizes the
 * tree; loading and coordination live in {@link useFileBrowser}, and this only
 * assembles the view.
 */
export const FileBrowserContent: FileBrowserComponent = forwardRef<
  FileBrowserHandle,
  FileBrowserProps
>(function FileBrowser(props, ref) {
  const {
    uri,
    rootUri = 'viking://',
    locale: localeProp,
    readOnly,
    previewActions,
    onEditingStateChange,
    onPreviewError,
    treeFooter,
    previewSlots,
    labels,
    requestOptions,
  } = props;
  const rest = fileBrowserDomProps(props);
  const locale = useLocale(localeProp);
  const { currentUri, isControlled, reportedUri, changeUri } =
    useFileBrowserUri(uri, props.defaultUri, props.onUriChange);
  const {
    ref: layoutRef,
    stacked,
    divider,
    layoutStyle,
  } = useFileBrowserLayout(locale);
  const text = resolveLabels(labels, locale, stacked);

  // Keep preview and summary copy stable until resources or host overrides change.
  const copyRevision = getI18nRevision();
  const { summaryLabels, previewLabels } = useMemo(
    () => resolvePaneLabels(labels, locale),
    [labels, locale, copyRevision],
  );
  const previewRef = useRef<FilePreviewHandle>(null);
  const hostLeave = useRef(props.confirmResourceLeave);
  hostLeave.current = props.confirmResourceLeave;
  const confirmLeave = useCallback(() => {
    const native = previewRef.current?.confirmLeave() ?? true;
    const host = () => hostLeave.current?.() ?? true;
    return typeof native === 'boolean'
      ? native && host()
      : native.then((allowed) => allowed && host());
  }, []);
  const browser = useFileBrowser({
    confirmLeave,
    rootUri,
    acl: props.acl,
    readOnly,
    aclLabels: labels?.acl,
    hideDeniedEntries: props.hideDeniedEntries,
    locale,
    dashboardKinds: props.dashboardKinds,
    experienceDataSource: props.experienceDataSource,
    experienceDashboardSlots: props.experienceDashboardSlots,
    renderDashboard: props.renderDashboard,
    dashboardLabels: labels?.dashboard,
    controlled: isControlled,
    summaryLabels,
    formatCharacterCount: text.formatCharacterCount,
    accessLabels: text,
    defaultExpandedUri: props.defaultExpandedUri,
    defaultExpandedUris: props.defaultExpandedUris,
    defaultExpansionSnapshot: props.defaultExpansionSnapshot,
    onExpandedUrisChange: props.onExpandedUrisChange,
    onExpansionSnapshotChange: props.onExpansionSnapshotChange,
    currentUri,
    requestOptions,
    onUriChange: changeUri,
    onSelect: props.onSelect,
  });
  const { currentUri: previewUri, previewError } = browser;
  useEffect(() => {
    if (previewUri && previewError) {
      onPreviewError?.(previewUri, previewError);
    }
  }, [onPreviewError, previewUri, previewError]);
  const { permissions } = browser;
  const pack = usePackImportPicker(layoutRef, text, locale, permissions);
  const navigation = useFileBrowserHandle(
    browser,
    ref,
    rootUri,
    uri,
    reportedUri,
    pack.choosePackFile,
    confirmLeave,
    props.revealInitialUri
      ? 'reveal'
      : props.defaultExpansionSnapshot !== undefined ||
          props.defaultExpandedUris !== undefined
        ? 'preserve'
        : undefined,
  );

  const search = useFileBrowserSearchDialog(layoutRef);
  const baseClass = `ov-file-browser${stacked ? ' ov-file-browser--stacked' : ''}`;

  const tree = (
    <FileBrowserTreePane
      treeRef={navigation.treeRef}
      treeScrollRef={navigation.treeScrollRef}
      rootUri={rootUri}
      entries={{
        agentConnect: props.agentConnect,
        agentConnectOpen: props.agentConnectOpen,
        onAgentConnectOpenChange: props.onAgentConnectOpenChange,
        onConnectAgent: props.onConnectAgent,
        onConnectAgentIntent: props.onConnectAgentIntent,
        onImportResources: props.onImportResources,
        renderImportResources: props.renderImportResources,
        labels: labels?.actionBar,
      }}
      onSearch={search.show}
      onAdvancedSearch={search.showAdvanced}
      advancedOpen={search.advanced && search.open}
      browser={browser}
      treeLabels={text.tree}
      getTreeRowAttributes={props.getTreeRowAttributes}
      footer={treeFooter ?? props.slots?.treeFooter}
      locale={locale}
      dashboardLabels={labels?.dashboard}
      searchPlaceholder={text.searchPlaceholder}
      advancedLabel={text.searchAdvancedLabel}
      refreshLabel={text.refresh}
      retryLabel={text.retry}
    />
  );
  const exposure = useExposureRef('file_browser_show', layoutRef);
  return (
    <LocaleProvider locale={locale}>
      <div
        {...rest}
        ref={exposure}
        className={[baseClass, rest.className].filter(Boolean).join(' ')}
        {...search.shortcut}
        style={{ ...rest.style, ...layoutStyle }}
      >
        <FileBrowserTreePanel
          divider={divider}
          stacked={stacked}
          resizeLabel={text.resizeTree}
        >
          {tree}
        </FileBrowserTreePanel>

        <FileBrowserPreviewPane
          previewRef={previewRef}
          browser={browser}
          permissions={permissions}
          rootUri={rootUri}
          locale={locale}
          text={text}
          previewLabels={previewLabels}
          readOnly={readOnly}
          previewActions={previewActions}
          canEditCompileSkill={props.canEditCompileSkill}
          previewSlots={previewSlots}
          onEditingStateChange={onEditingStateChange}
          requestOptions={requestOptions}
        />
      </div>
      {permissions.drawer}
      {pack.dialog}
      <FileBrowserSearch
        key={search.session}
        {...search.dialog}
        locale={locale}
        rootUri={rootUri}
        text={text}
        requestOptions={requestOptions}
        onOpenResource={(target) => {
          void navigation.openResource(target).catch(() => undefined);
        }}
      />
    </LocaleProvider>
  );
});
