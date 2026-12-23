import { scopeKeyOf } from '../../shared/request/fs-scope.js';
import { useFileBrowserNavigation } from './use-file-browser-navigation.js';
import { useFileBrowserSelection } from './use-file-browser-selection.js';
import { getFileChangedDuringEdit } from './built-in-labels.js';
import { useLocale } from '../../shared/locale-context.js';
import { resolveLabels, resolveSummaryLabels } from './file-browser-labels.js';
import { useState } from 'react';
import { useDirectoryPreviewLevels } from './use-directory-preview-levels.js';

import { useOvClient } from '../../client/provider.js';
import { useFsPreview } from './use-fs-preview.js';
import { isoTimestamp } from './fs-stat.js';
import { dashboardKey, mergeDashboardTab } from './dashboard-model.js';
import { useBrowserDashboards } from './use-browser-dashboards.js';
import { useFsTree } from './use-fs-tree.js';
import { useFileBrowserTreeActions } from './use-file-browser-tree-actions.js';
import { useFileBrowserResourceActions } from './use-file-browser-resource-actions.js';
import { useSelectedRowId } from './use-selected-row-id.js';
import { useWikiSaveIndexRefresh } from './use-wiki-save-index-refresh.js';
import { useFileBrowserRootCheck } from './use-file-browser-root-check.js';
import type { useFileBrowserAcl } from './use-file-browser-acl.js';
import { splitFileBrowserOptions } from './file-browser-options.js';
import type {
  FileBrowserApi,
  UseFileBrowserOptions,
} from './file-browser-state-types.js';

const allowLeave = () => true;

/**
 * 文件浏览模块的目录与预览联动：目录行展开树，文件行打开预览。
 * 搜索弹窗独立管理查询与筛选，不改变目录树；点中结果时通过 `openResource`
 * 把选中与展开交给这里。
 *
 * Coordinates directory loading and preview selection. The search dialog owns its
 * query and filters separately and leaves the tree unchanged; picking a result hands
 * the selection and expansion back through `openResource`.
 */
export function useFileBrowser(
  rawOptions: UseFileBrowserOptions,
): FileBrowserApi & {
  permissions: ReturnType<typeof useFileBrowserAcl>;
} {
  const {
    rootUri,
    acl,
    readOnly,
    aclLabels,
    dashboard,
    controlled,
    summaryLabels,
    accessLabels,
    formatCharacterCount,
    currentUri,
    requestOptions,
    onUriChange,
    confirmLeave = allowLeave,
    onSelect,
    expansionOptions,
  } = splitFileBrowserOptions(rawOptions);
  const locale = useLocale();
  const text = resolveLabels(accessLabels, locale);
  const client = useOvClient('local');
  const [pendingUri, setPendingUri] = useState<string | null>(currentUri);
  const tree = useFsTree({
    client,
    rootUri,
    requestOptions,
    ...expansionOptions,
  });
  const {
    actions: treeActions,
    refreshing,
    refreshGeneration,
  } = useFileBrowserTreeActions(tree);
  // 当前资源是目录还是文件，决定预览读摘要还是正文。
  //
  // 判定不能用「可见行里有没有这一行」：根目录本身从不出现在 `tree.rows` 里，
  // 祖先折叠后其后代也从那份展平列表里消失。两者都会被误判成文件，于是根目录
  // 和折叠中的子目录丢掉 L0/L1 摘要、改去读正文。这里改为按树已知的目录集合
  // 判定，它与可见性无关。
  //
  // Whether the current resource is a directory decides whether the preview reads a
  // summary or content.
  //
  // The answer cannot come from "is this row visible": the root itself never appears
  // in `tree.rows`, and collapsing an ancestor removes its descendants from that
  // flattened list. Both would be misread as files, so the root and a nested
  // directory under a collapsed ancestor would lose their L0/L1 summary and read
  // content instead. The decision therefore uses the set of directories the tree
  // knows about, which is independent of visibility.
  // 受控时以宿主给的值为准；非受控时以模块自己记下的选中为准。
  //
  // 非受控**不能**写成 `currentUri ?? pendingUri`：`currentUri` 在非受控模式下只是
  // 初始值，一旦宿主给了非空的初值，这个表达式会永远压过 `pendingUri`，模块自己
  // 上报的选中就再也生效不了，预览也就停在初值上。`pendingUri` 本来就以
  // `currentUri` 为初值，因此只用它即可。
  //
  // While controlled the host's value wins; while uncontrolled the module's own
  // remembered selection wins.
  //
  // Uncontrolled must **not** be written as `currentUri ?? pendingUri`: there
  // `currentUri` is only the initial value, so any non-null initial value would win
  // forever and a selection the module reports could never take effect, leaving the
  // preview stuck on the initial resource. `pendingUri` is seeded from `currentUri`
  // anyway, so using it alone is correct.
  const activeUri = controlled ? currentUri : pendingUri;
  const { identifyUri } = tree;
  const {
    blocked,
    resourceType,
    dashboardHint,
    wikiDashboardRequiresWrite,
    guardedWikiUri,
    permissions,
  } = useFileBrowserSelection(activeUri, tree, {
    dashboardKinds: dashboard.dashboardKinds,
    refreshGeneration,
    requestOptions,
    acl,
    readOnly,
    locale,
    aclLabels,
    refresh: treeActions.refresh,
  });
  const { requestUri, previewLevel, previewAnchor, setAnchor, consumeAnchor } =
    useDirectoryPreviewLevels(activeUri);
  const { rows } = tree;
  const navigation = useFileBrowserNavigation({
    scope: scopeKeyOf(client, requestOptions, rootUri),
    tree,
    activeUri,
    requestUri,
    setAnchor,
    confirmLeave,
    setPendingUri,
    onUriChange,
  });
  const { openResource, openParent, confirmNavigation } = navigation;
  const inRoot = useFileBrowserRootCheck({
    rootUri,
    requestOptions,
    identifyUri,
    resolveHome: tree.resolveHome,
  });

  const boards = useBrowserDashboards({
    rows,
    dashboardHint,
    uri: blocked ? null : activeUri,
    rootUri,
    identifyUri,
    generation: refreshGeneration,
    requestOptions,
    onOpenUri: openResource,
    ...dashboard,
    canViewWiki:
      !guardedWikiUri || (!readOnly && permissions.hasConfirmedWrite),
    wikiDashboardRequiresWrite,
    listedWritableUris: readOnly ? undefined : tree.listedWritableUris,
  });
  const onWikiIndexingTask = useWikiSaveIndexRefresh({
    rootUri,
    requestOptions,
    onIndexed: () =>
      void tree
        .refresh()
        .then(boards.refreshConflicts, boards.refreshConflicts),
  });

  const listedEntry = tree.listedEntryOf(activeUri);
  const { setActiveKey, ...preview } = useFsPreview({
    // A controlled deep link already identifies the preview target. Let the preview
    // resolve its type and body while the root tree loads instead of serializing the
    // two independent requests. The preview lookup owns cancellation and stale-result
    // isolation; the tree can still replace the unknown type once its listing lands.
    client,
    onStaleDraft: () => new Error(getFileChangedDuringEdit()),
    // 非受控模式下 currentUri 是 null，真正选中的是 pendingUri；预览要跟着
    // 实际选中的资源走，否则内部维护的选中永远不会加载预览。
    //
    // Under the uncontrolled mode `currentUri` is null and `pendingUri` holds the
    // real selection, so the preview follows that instead — otherwise a selection
    // the module owns would never load anything.
    uri: blocked ? null : activeUri,
    resourceType,
    ...previewLevel,
    listedUpdatedAt: isoTimestamp(listedEntry?.modTime),
    listedExpiresAt: listedEntry?.expires_at,
    labels: summaryLabels ?? resolveSummaryLabels(locale),
    formatCharacterCount: formatCharacterCount ?? text.formatCharacterCount,
    openParent,
    generation: refreshGeneration,
    onWikiIndexingTask,
    requestOptions,
    ...boards.previewOptions,
  });

  const actions = useFileBrowserResourceActions({
    activeUri,
    boards,
    tree: { ...tree, cancelReveal: navigation.cancelReveal },
    treeActions,
    requestUri,
    openResource,
    navigationSequenceRef: navigation.navigationSequence,
    rootCheck: navigation.rootCheck,
    callerSignal: requestOptions?.signal ?? navigation.providerSignal,
    onAnchorChange: navigation.recordAnchor,
    inRoot,
    confirmNavigation,
    setActiveKey,
    selectUri: navigation.selectUri,
    onSelect,
  });

  const selectedId = useSelectedRowId(rows, activeUri, identifyUri);
  const previewError = blocked
    ? new Error(text[blocked === 'denied' ? 'accessDenied' : 'traverseOnly'])
    : preview.error;
  return {
    rows,
    permissions,
    confirmNavigation,
    selectedId,
    identifyUri,
    // 上报**实际生效**的资源，而不是宿主传进来的那个 prop：非受控时后者只是初值，
    // 选中新的文件之后它不再变化，消费 `currentUri` 的自定义视图与操作会指向一个
    // 与预览不一致的资源。
    //
    // Report the **effective** resource rather than the prop the host passed: while
    // uncontrolled that prop is only the initial value and stops changing after a new
    // selection, so a custom view or action reading `currentUri` would target a
    // different resource than the preview shows.
    currentUri: activeUri,
    treeMonitoring: tree.monitoring,
    previewMonitoring: preview.monitoring,
    wikiSaveFeedback: preview.wikiSaveFeedback,
    isReady: tree.isReady,
    error: tree.error ?? previewError,
    treeError: tree.error,
    previewError,
    fileReadFailed: !blocked && preview.fileReadFailed,
    dashboards: boards.dashboards,
    previewDashboard: boards.current,
    previewIsCompile: preview.isCompileOutput,
    previewHasDirectorySummary: preview.hasDirectorySummary,
    dashboardError: boards.error,
    refreshWikiConflicts: boards.refreshConflicts,
    previewTabs: mergeDashboardTab(preview.tabs, boards.tab, Boolean(blocked)),
    previewKey:
      boards.isOpen && activeUri ? dashboardKey(activeUri) : preview.activeKey,
    previewAnchor,
    previewLevelKey: previewLevel.activeLevelKey,
    consumeAnchor,
    previewFooter: preview.footer,
    previewUpdatedAt: preview.updatedAt,
    previewExpiresAt: preview.expiresAt,
    refreshing,
    refreshGeneration,
    actions,
  };
}
