import { useResourceLeave } from './use-resource-leave.js';
import { useMissingFile } from './use-missing-file.js';
import { useOvClient } from '../../client/provider.js';
import { scopeKeyOf } from '../../shared/request/fs-scope.js';
import type { Ref } from 'react';
import { useExposureRef } from '../../shared/analytics/use-exposure.js';
import { useLocale } from '../../shared/locale-context.js';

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

const NO_BOARDS: readonly never[] = [];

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
export const FileBrowserContent: FileBrowserComponent = function FileBrowser({
  ref = null,
  ...props
}: FileBrowserProps & { ref?: Ref<FileBrowserHandle> }) {
  const {
    uri,
    rootUri = 'viking://',
    readOnly: restriction,
    previewActions,
    onEditingStateChange,
    confirmResourceLeave,
    slots: previewSlots,
  } = props;
  const initial = props.defaultExpansion;
  const snapshot = typeof initial === 'object' ? initial : undefined;
  const access =
    typeof props.acl === 'object' && props.acl.enabled === false
      ? false
      : props.acl;
  const readOnly =
    typeof restriction === 'function'
      ? restriction({ kind: 'resource' })
      : restriction;
  const rest = fileBrowserDomProps(props);
  const locale = useLocale();
  const { currentUri, isControlled, reportedUri, changeUri, reselect } =
    useFileBrowserUri(uri, props.defaultUri, props.onNavigate);
  const {
    ref: layoutRef,
    stacked,
    divider,
    layoutStyle,
  } = useFileBrowserLayout(locale);
  const text = resolveLabels(undefined, locale, stacked);

  const { summaryLabels, previewLabels } = resolvePaneLabels(undefined, locale);
  const { previewRef, confirmLeave } = useResourceLeave(confirmResourceLeave);
  const browser = useFileBrowser({
    confirmLeave,
    rootUri,
    acl: access,
    readOnly,
    filterDeniedEntries:
      typeof props.acl === 'object' && props.acl.deniedEntries === 'hide',
    dashboardKinds: props.slots?.dashboard === null ? NO_BOARDS : undefined,
    experienceDataSource: props.experienceDataSource,
    renderDashboard: props.slots?.dashboard ?? undefined,
    controlled: isControlled,
    summaryLabels,
    formatCharacterCount: text.formatCharacterCount,
    accessLabels: text,
    defaultExpandedPathUri: typeof initial === 'string' ? initial : undefined,
    defaultExpansionSnapshot: snapshot,
    onExpansionSnapshotChange: props.onExpansionSnapshotChange,
    currentUri,
    onUriChange: changeUri,
    onSelect: reselect,
  });
  const { currentUri: previewUri, previewError, refreshGeneration } = browser;
  const scope = scopeKeyOf(useOvClient('local'), undefined, rootUri);
  useMissingFile(
    scope,
    previewUri,
    previewError,
    refreshGeneration,
    isControlled && browser.fileReadFailed ? props.onNavigate : undefined,
  );
  const { permissions } = browser;
  const pack = usePackImportPicker(layoutRef, text, locale, permissions);
  const navigation = useFileBrowserHandle(
    browser,
    ref,
    previewRef,
    rootUri,
    uri,
    reportedUri,
    pack.choosePackFile,
    confirmLeave,
    snapshot &&
      (snapshot.selectedUri === undefined || snapshot.selectedUri === uri)
      ? 'preserve'
      : 'reveal',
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
        connectAgent: props.slots?.connectAgent,
        importDisabled: readOnly,
        onImportResources: props.onImportResources,
        importResources: props.slots?.importResources,
      }}
      onSearch={search.show}
      onAdvancedSearch={search.showAdvanced}
      advancedOpen={search.advanced && search.open}
      browser={browser}
      treeLabels={text.tree}
      footer={props.slots?.treeFooter}
      searchPlaceholder={text.searchPlaceholder}
      advancedLabel={text.searchAdvancedLabel}
      refreshLabel={text.refresh}
      retryLabel={text.retry}
    />
  );
  const exposure = useExposureRef('file_browser_show', layoutRef);
  return (
    <>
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
          canEditCompileSkill={
            typeof restriction === 'function'
              ? (skillUri, compileName) =>
                  !restriction({ kind: 'compileSkill', skillUri, compileName })
              : undefined
          }
          previewSlots={previewSlots}
          systemFileEditing={props.systemFileEditing}
          onEditingStateChange={onEditingStateChange}
        />
      </div>
      {permissions.drawer}
      {pack.dialog}
      <FileBrowserSearch
        key={search.session}
        activeUri={previewUri}
        scope={scope}
        identifyUri={browser.identifyUri}
        {...search.dialog}
        locale={locale}
        rootUri={rootUri}
        text={text}
        onOpenResource={navigation.openSearchResult}
      />
    </>
  );
};
