import { useLocale } from '../../shared/locale-context.js';
import { resolveLabels, resolveSummaryLabels } from './file-browser-labels.js';
import { useMemo, useRef, useState } from 'react';
import { useDirectoryPreviewLevels } from './use-directory-preview-levels.js';

import { useOvClient } from '../../client/provider.js';
import { useFsPreview } from './use-fs-preview.js';
import { dashboardKey, mergeDashboardTab } from './dashboard-model.js';
import { useBrowserDashboards } from './use-browser-dashboards.js';
import { useFsTree } from './use-fs-tree.js';
import { useFileBrowserTreeActions } from './use-file-browser-tree-actions.js';
import { useFileBrowserResourceActions } from './use-file-browser-resource-actions.js';
import { useStableCallback } from './use-stable-callback.js';
import { findSelectedRowId } from './fs-uri.js';
import { useWikiSaveIndexRefresh } from './use-wiki-save-index-refresh.js';
import { resolveIdentityLayer } from '../../client/options.js';
import {
  needsHomeIdentity,
  resourceUriIdentity,
} from '../../shared/resource-uri.js';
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
}: UseFileBrowserOptions): FileBrowserApi {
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
  const { requestUri, previewLevel, previewAnchor, setAnchor, consumeAnchor } =
    useDirectoryPreviewLevels(activeUri);
  const { identifyUri } = tree;
  const blocked = tree.accessOf(activeUri);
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
  const { open: openTree, cancelReveal } = tree;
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
    if (leave !== true && !(await leave)) return;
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
  // Same boundary the tree uses when revealing a row: the root itself, or anything under it.
  // `identifyUri` applies the `viking://~` home alias, but that alias is only known after the
  // home lookup resolves — and a closure captured before then keeps reading the old value.
  // The comparison therefore normalizes both sides with the home this call just resolved
  // instead of going back through `identifyUri`.
  //
  // 与目录树定位行时相同的边界：根本身，或根之下的资源。`identifyUri` 会应用 `viking://~`
  // 别名，但该别名要等 home 查询返回，而在此之前捕获的闭包会一直读到旧值。因此这里用本次
  // 调用刚解析出的 home 同时规范化两侧，不再回走 `identifyUri`。
  const { resolveHome } = tree;
  // The root can change while a home lookup is in flight (a host may switch scope). The
  // comparison after the await must use the root in effect now, not the one captured when
  // the lookup started — otherwise an old target passes and gets selected.
  //
  // 宿主可能切换作用域，home 查询在途时根会变化。await 之后的比较必须用当前生效的根，
  // 而不是查询发起时捕获的根，否则旧目标会被放行并选中。
  const currentRoot = useRef(rootUri);
  currentRoot.current = rootUri;
  // A host can switch account or gateway while keeping the same rootUri, so the root alone
  // does not identify the scope a lookup was started in.
  //
  // 宿主可能在保持同一 rootUri 的情况下切换账号或网关，因此单靠根无法标识查询发起时
  // 所处的数据作用域。
  // Evaluate the identity fields the way the client will, so a resolver that returns a
  // different account between two calls produces a different snapshot.
  //
  // 按客户端的方式求值身份字段，让两次调用之间返回不同账号的解析器得到不同的快照。
  const resolvedIdentity = useStableCallback(async (): Promise<string> => {
    const layer = await resolveIdentityLayer(requestOptions);
    return JSON.stringify(layer);
  });
  const inRoot = useStableCallback(
    async (uri: string, signal?: AbortSignal): Promise<boolean> => {
      const inside = (root: string, identify: (value: string) => string) => {
        const target = identify(uri);
        const base = identify(root);
        if (target === base) return true;
        const prefix = base.endsWith('/') ? base : `${base}/`;
        return target.startsWith(prefix);
      };
      const startedRoot = rootUri;
      // Snapshot the identity the lookup starts under; a resolver can return a different
      // value by the time it finishes.
      //
      // 记录查询发起时的实际身份；解析器可能在结束前返回不同的值。
      let startedIdentity: string;
      try {
        startedIdentity = await resolvedIdentity();
      } catch {
        return false;
      }
      // The fast path uses `identifyUri`, which already carries a configured userId or a
      // previously resolved home — an already-known alias must not cost another request.
      //
      // 快路径用 `identifyUri`：它已包含配置的 userId 或此前解析出的 home，已知别名不应
      // 再发一次请求。
      if (inside(startedRoot, identifyUri)) return true;
      if (!needsHomeIdentity(uri, startedRoot)) return false;
      // Only a mixed alias/user spelling can flip the verdict. The home this call resolves
      // must take part in the comparison: `identifyUri` was captured by the render that
      // started this call, so awaiting does not update it.
      //
      // 只有别名与 user 混写才可能改变结论。本次调用解析出的 home 必须参与比较：
      // `identifyUri` 由发起本次调用的那次渲染捕获，await 不会更新它。
      const controller = new AbortController();
      let home: string | undefined;
      try {
        home = await resolveHome(signal ?? controller.signal);
      } catch {
        return false;
      }
      const rootNow = currentRoot.current;
      if (rootNow !== startedRoot) return false;
      // `scopeKeyOf` identifies a function-valued field by the function itself, so a
      // resolver that returns A and later B keeps the same key. Comparing the evaluated
      // identity instead is what catches that switch.
      //
      // `scopeKeyOf` 用函数本身标识函数形式的字段，因此先返回 A 后返回 B 的解析器键不变。
      // 改为比较求值后的实际身份，才能发现这种切换。
      let identityNow: string;
      try {
        identityNow = await resolvedIdentity();
      } catch {
        return false;
      }
      if (identityNow !== startedIdentity) return false;
      return inside(rootNow, (value) => resourceUriIdentity(value, home));
    },
  );

  const resourceType = tree.resourceTypeOf(activeUri);
  const boards = useBrowserDashboards({
    rows,
    metadataRows: tree.metadataRows,
    resourceType,
    uri: blocked ? null : activeUri,
    rootUri,
    identifyUri,
    generation: refreshGeneration,
    locale,
    requestOptions,
    onOpenUri: openResource,
    dashboardKinds,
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
    tree,
    treeActions,
    requestUri,
    openResource,
    navigationSequenceRef: navigationSequence,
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
