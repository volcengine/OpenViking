import { getFileChangedDuringEdit } from './built-in-labels.js';
import { useLocale } from '../../shared/locale-context.js';
import { resolveLabels, resolveSummaryLabels } from './file-browser-labels.js';
import { useMemo, useRef, useState } from 'react';
import { useDirectoryPreviewLevels } from './use-directory-preview-levels.js';

import { useOvClient, useOvSignal } from '../../client/provider.js';
import { useFsPreview } from './use-fs-preview.js';
import { dashboardKey, mergeDashboardTab } from './dashboard-model.js';
import { useBrowserDashboards } from './use-browser-dashboards.js';
import { useFsTree } from './use-fs-tree.js';
import { useFileBrowserTreeActions } from './use-file-browser-tree-actions.js';
import { useFileBrowserResourceActions } from './use-file-browser-resource-actions.js';
import { useStableCallback } from './use-stable-callback.js';
import { findSelectedRowId } from './fs-uri.js';
import { useWikiSaveIndexRefresh } from './use-wiki-save-index-refresh.js';
import { useFileBrowserRootCheck } from './use-file-browser-root-check.js';
import { useFileBrowserAcl } from './use-file-browser-acl.js';
import { useDashboardHint } from './use-dashboard-metadata.js';
import type {
  FileBrowserApi,
  UseFileBrowserOptions,
} from './file-browser-state-types.js';
import type { FileBrowserOpenResourceOptions } from './resource-navigation-types.js';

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
export function useFileBrowser({
  rootUri,
  acl,
  readOnly,
  aclLabels,
  locale: localeProp,
  dashboardKinds,
  experienceDataSource,
  experienceDashboardSlots,
  renderDashboard,
  dashboardLabels,
  controlled = false,
  summaryLabels,
  accessLabels,
  formatCharacterCount,
  currentUri,
  requestOptions,
  onUriChange,
  confirmLeave = allowLeave,
  onSelect,
  ...expansionOptions
}: UseFileBrowserOptions): FileBrowserApi & {
  permissions: ReturnType<typeof useFileBrowserAcl>;
} {
  const locale = useLocale(localeProp);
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
  const blocked = tree.accessOf(activeUri);
  const resourceType = tree.resourceTypeOf(activeUri);
  const dashboardHint = useDashboardHint({
    uri: blocked ? null : activeUri,
    rows: tree.metadataRows,
    dashboardKinds,
    resourceType,
    generation: refreshGeneration,
    requestOptions,
  });
  const wikiDashboardRequiresWrite =
    typeof acl === 'object' ? acl.wikiDashboardRequiresWrite : undefined;
  const guardedWikiUri = [dashboardHint.canonicalUri, activeUri].find(
    (uri) => uri && wikiDashboardRequiresWrite?.(identifyUri(uri)),
  );
  const permissionUri = guardedWikiUri
    ? identifyUri(guardedWikiUri)
    : activeUri;
  const permissions = useFileBrowserAcl({
    uri: permissionUri,
    acl,
    readOnly,
    locale,
    labels: aclLabels,
    requestOptions,
    refreshGeneration,
    refresh: treeActions.refresh,
  });
  const { requestUri, previewLevel, previewAnchor, setAnchor, consumeAnchor } =
    useDirectoryPreviewLevels(activeUri);
  // 三态而不是布尔：不在已知目录集合里既可能是文件，也可能是还没加载过的目录，
  // 两者要走的接口不同，不能合并成「不是目录」。
  //
  // Three states rather than a boolean: absent from the known directory set may mean a
  // file or a directory that has not been loaded yet, and the two read different
  // endpoints, so they cannot collapse into "not a directory".

  // 面包屑上点某一级祖先，就选中它——和点树上的那一行是同一个动作，因此共用
  // 同一条选中路径，而不是另开一个只改预览的入口。
  //
  // 回调引用必须稳定，且不能依赖 `onUriChange`：宿主传内联箭头函数时它每轮都
  // 变，这个回调跟着变，预览的取数 effect 依赖它，于是每次提交都重跑并取消
  // 上一次请求——一次选中就能滚成无限重载。用 ref 读最新的通知函数，依赖只留
  // 树操作。
  //
  // Clicking an ancestor in the breadcrumb selects it — the same action as clicking
  // that row in the tree, so it goes through the same selection path rather than a
  // second entry point that only changes the preview.
  //
  // The callback must keep a stable identity and must not depend on `onUriChange`:
  // a host passing an inline arrow function changes it every render, which would
  // change this callback, and the preview's loading effect depends on it — so every
  // commit would re-run the effect and cancel the previous request, turning one
  // selection into an endless reload. Refs carry the latest notification and tree
  // operations while the callback identity stays fixed.
  const { open: openTree, cancelReveal: cancelTreeReveal } = tree;
  const providerSignal = useOvSignal();
  const rootCheck = useRef<AbortController | null>(null);
  const cancelReveal = useStableCallback(() => {
    rootCheck.current?.abort();
    cancelTreeReveal();
  });
  const notifyUriChange = useRef(onUriChange);
  notifyUriChange.current = onUriChange;
  const confirmNavigation = useStableCallback((target: string) =>
    target === activeUri ? true : confirmLeave(),
  );
  const { rows, openPath } = tree;
  // Every navigation — link, tree row, breadcrumb, dashboard — advances this. A root check
  // may await a home lookup, and whatever the user does next must win over that pending
  // navigation instead of being overwritten when it resolves.
  //
  // 每次导航（链接、树行、面包屑、仪表盘）都推进它。根校验可能等待 home 查询，用户随后
  // 的操作必须优先于那次挂起的导航，而不是在它解析后被覆盖。
  const navigationSequence = useRef(0);
  const openParent = useStableCallback(async (uri: string) => {
    const leave = confirmNavigation(uri);
    if (leave !== true && !(await leave)) {
      return;
    }
    // The preview's breadcrumb reaches here, not the actions object, so it has to
    // invalidate a pending link navigation itself.
    //
    // 预览面包屑走的是这里而不是 actions 对象，因此需要自己作废挂起的链接导航。
    navigationSequence.current += 1;
    cancelReveal();
    setPendingUri(uri);
    notifyUriChange.current(uri);
    await openTree(uri);
  });
  const openResource = useMemo(
    () =>
      async (resource: string, options?: FileBrowserOpenResourceOptions) => {
        const uri = requestUri(resource);
        // The breadcrumb and the preview pane reach here directly, so this is where their
        // navigation has to invalidate a pending link navigation.
        //
        // 面包屑与预览面板直接走这里，因此它们的导航也要在这里作废挂起的链接导航。
        navigationSequence.current += 1;
        setAnchor(uri, options?.anchor);
        cancelReveal();
        setPendingUri(uri);
        notifyUriChange.current(uri);
        const directory = tree.directoryUris.has(identifyUri(uri))
          ? uri
          : uri.slice(0, uri.lastIndexOf('/'));
        await openPath(directory);
      },
    [
      cancelReveal,
      openPath,
      setAnchor,
      tree.directoryUris,
      identifyUri,
      requestUri,
    ],
  );
  // The actions object is what the preview pane actually calls, so the anchor must be
  // recorded there too; `openResource` above serves the host-facing handle.
  //
  // 预览面板实际调用的是 actions 对象，锚点也要在那里记录；上面的 `openResource`
  // 服务的是宿主句柄。
  const recordAnchor = useStableCallback((uri: string, anchor?: string) => {
    setAnchor(uri, anchor);
  });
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
    locale,
    requestOptions,
    onOpenUri: openResource,
    dashboardKinds,
    canViewWiki:
      !guardedWikiUri || (!readOnly && permissions.hasConfirmedWrite),
    wikiDashboardRequiresWrite,
    listedWritableUris: readOnly ? undefined : tree.listedWritableUris,
    experienceDataSource,
    experienceDashboardSlots,
    renderDashboard,
    dashboardLabels,
  });
  const onWikiIndexingTask = useWikiSaveIndexRefresh({
    rootUri,
    requestOptions,
    onIndexed: () => {
      void tree
        .refresh()
        .then(boards.refreshConflicts, boards.refreshConflicts);
    },
  });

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
    listedUpdatedAt: tree.listedUpdatedAtOf(activeUri),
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
    tree: { ...tree, cancelReveal },
    treeActions,
    requestUri,
    openResource,
    navigationSequenceRef: navigationSequence,
    rootCheck,
    callerSignal: requestOptions?.signal ?? providerSignal,
    onAnchorChange: recordAnchor,
    inRoot,
    confirmLeave,
    setActiveKey,
    selectUri: (uri) => {
      setPendingUri(uri);
      notifyUriChange.current(uri);
    },
    onSelect,
  });

  const previewError = blocked
    ? new Error(text[blocked === 'denied' ? 'accessDenied' : 'traverseOnly'])
    : preview.error;
  return {
    rows,
    permissions,
    confirmNavigation,
    selectedId: useMemo(
      () => findSelectedRowId(rows, activeUri, identifyUri),
      [rows, activeUri, identifyUri],
    ),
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
    refreshing,
    refreshGeneration,
    actions,
  };
}
