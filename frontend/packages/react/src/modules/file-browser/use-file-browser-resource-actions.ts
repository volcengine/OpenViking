import { useCallback, useEffect, useMemo, useRef } from 'react';
import type { RefObject } from 'react';
import type {
  FileBrowserActions,
  UseFileBrowserOptions,
} from './file-browser-state-types.js';
import type { useBrowserDashboards } from './use-browser-dashboards.js';
import type { useFileBrowserTreeActions } from './use-file-browser-tree-actions.js';
import type { useFsTree } from './use-fs-tree.js';
import { dashboardKey } from './dashboard-model.js';
import { useStableCallback } from './use-stable-callback.js';
import { checkNavigationRoot } from './use-file-browser-root-check.js';

interface Options extends Pick<UseFileBrowserOptions, 'onSelect'> {
  confirmLeave: NonNullable<UseFileBrowserOptions['confirmLeave']>;
  activeUri: string | null;
  boards: Pick<
    ReturnType<typeof useBrowserDashboards>,
    'open' | 'selectDashboard' | 'close' | 'isOpen' | 'dashboards' | 'current'
  >;
  tree: Pick<
    ReturnType<typeof useFsTree>,
    'rows' | 'open' | 'toggleExpand' | 'cancelReveal' | 'reveal'
  >;
  treeActions: ReturnType<typeof useFileBrowserTreeActions>['actions'];
  requestUri: (resource: string) => string;
  openResource: FileBrowserActions['openUri'];
  /** 记录或清除某个目标资源的跨文档锚点。 Record or clear a target's fragment. */
  onAnchorChange?: (uri: string, anchor?: string) => void;
  /** 与宿主共用的导航序号，任何入口的导航都推进它。 */
  navigationSequenceRef: RefObject<number>;
  /** 目标是否落在目录树的根子树内；与目录树定位使用同一规则。 */
  inRoot: (uri: string, signal: AbortSignal) => Promise<boolean>;
  rootCheck: RefObject<AbortController | null>;
  callerSignal?: AbortSignal;
  selectUri: (uri: string) => void;
  setActiveKey: (key: string) => void;
}

export function useFileBrowserResourceActions({
  activeUri,
  boards: {
    open: openDashboard,
    selectDashboard,
    close: closeDashboard,
    isOpen,
    dashboards,
    current,
  },
  tree: { rows, open: openTree, cancelReveal, reveal, toggleExpand },
  treeActions,
  requestUri,
  openResource,
  navigationSequenceRef,
  onAnchorChange,
  inRoot,
  rootCheck,
  callerSignal,
  confirmLeave,
  setActiveKey,
  selectUri,
  onSelect,
}: Options) {
  const chooseUri = useStableCallback(selectUri);
  const isActiveUri = useStableCallback((uri: string) => uri === activeUri);
  const notifySelect = useStableCallback(
    (row: Parameters<FileBrowserActions['select']>[0]) => onSelect?.(row),
  );
  const findCurrentRow = useStableCallback((id: string) =>
    rows.find((row) => row.id === id),
  );
  const openConfirmedDashboard = useStableCallback((uri: string) => {
    if (dashboards.has(uri) || current?.uri === uri) {
      openDashboard(uri);
    }
  });
  // Shared with the owner so every navigation entry point advances the same counter. The
  // root check may await a home lookup, and the user can pick another resource meanwhile —
  // that pick must win, so a superseded navigation drops its result instead of pulling the
  // preview back to its own target.
  //
  // 与宿主共用同一个计数器，让每个导航入口推进同一份状态。根校验可能等待 home 查询，
  // 期间用户可能改选别的资源——那次改选必须生效，因此被取代的导航丢弃结果。
  const navigationSequence = navigationSequenceRef;
  // Unmounting must invalidate in-flight navigations too: a lookup that resolves after the
  // browser is gone would still call back into the host and rewrite its route. The flag is
  // re-armed on mount because Strict Mode runs the cleanup once before re-subscribing.
  //
  // 卸载同样要让在途导航失效：浏览器已消失后解析出来的查询仍会回调宿主、改写其路由。
  // Strict Mode 会先跑一次清理再重新挂载，因此挂载时要重新置位。
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      navigationSequence.current += 1;
      rootCheck.current?.abort();
    };
  }, [navigationSequence, rootCheck]);
  const navigateResource = useCallback<FileBrowserActions['openResource']>(
    async (resource, options) => {
      const uri = requestUri(resource);
      const sequence = ++navigationSequence.current;
      cancelReveal();
      if (
        !(await checkNavigationRoot({
          uri,
          inRoot,
          rootCheck,
          callerSignal,
        })) ||
        !mounted.current ||
        sequence !== navigationSequence.current
      ) {
        return false;
      }
      // The anchor belongs to this target, so it is recorded on the branch that actually
      // selects the resource; a different target clears it.
      //
      // 锚点属于这个目标，因此在实际选择资源的分支记录；切换到别的目标时清除。
      onAnchorChange?.(uri, options?.anchor);
      if (options?.view === 'dashboard') {
        selectDashboard(uri);
      } else {
        closeDashboard();
      }
      if (options?.view !== 'dashboard' || !isActiveUri(uri)) {
        chooseUri(uri);
      }
      return options?.reveal === false ? true : reveal(uri);
    },
    [
      callerSignal,
      cancelReveal,
      chooseUri,
      closeDashboard,
      inRoot,
      isActiveUri,
      navigationSequence,
      onAnchorChange,
      requestUri,
      reveal,
      rootCheck,
      selectDashboard,
    ],
  );
  return useMemo<FileBrowserActions>(
    () => ({
      select: async (row) => {
        if (row.disabled || row.selectable === false) {
          return;
        }
        if (row.uri === activeUri && isOpen) {
          notifySelect(row);
          return;
        }
        const sequence = ++navigationSequence.current;
        const leave = row.uri === activeUri || confirmLeave();
        const target =
          leave === true ? row : (await leave) && findCurrentRow(row.id);
        if (
          !mounted.current ||
          sequence !== navigationSequence.current ||
          !target ||
          target.kind !== 'entry' ||
          target.uri !== row.uri ||
          target.disabled ||
          target.selectable === false
        ) {
          return;
        }
        cancelReveal();
        closeDashboard();
        // A tree or breadcrumb selection is a navigation of its own, so any fragment left
        // over from a previous link no longer applies. Clearing it here (after the leave
        // confirmation, before the URI moves) keeps a link's own fragment intact, because
        // that path records it immediately before choosing the URI.
        //
        // 树或面包屑的选择本身就是一次导航，之前链接留下的片段不再适用。在这里清除（放在
        // 离开确认之后、URI 变更之前）不会误伤链接自身的片段——那条路径会在选 URI 前
        // 立刻记录它。
        onAnchorChange?.(target.uri, undefined);
        // Report the user's selection before an asynchronous tree expansion.
        chooseUri(target.uri);
        notifySelect(target);
        if (target.type === 'directory') {
          void openTree(target.uri);
        }
      },
      toggleExpand,
      ...treeActions,
      openUri: openResource,
      openResource: navigateResource,
      reveal,
      cancelReveal,
      openDashboard: (uri) => {
        const leave = (isOpen && uri === activeUri) || confirmLeave();
        if (leave === true) {
          // Opening a dashboard is a navigation of its own: a link still waiting on its
          // root check must not pull the preview back afterwards.
          //
          // 打开仪表盘本身就是一次导航：仍在等待根校验的链接不能事后把预览拉回去。
          cancelReveal();
          navigationSequence.current += 1;
          openDashboard(uri);
        } else if (leave) {
          void leave.then((confirmed) => {
            if (confirmed) {
              cancelReveal();
              navigationSequence.current += 1;
              openConfirmedDashboard(uri);
            }
          });
        }
      },
      setPreviewKey: (key) => {
        if (activeUri && key === dashboardKey(activeUri)) {
          openDashboard(activeUri);
        } else {
          closeDashboard();
          setActiveKey(key);
        }
      },
    }),
    [
      activeUri,
      cancelReveal,
      chooseUri,
      closeDashboard,
      confirmLeave,
      findCurrentRow,
      isOpen,
      navigateResource,
      notifySelect,
      onAnchorChange,
      openConfirmedDashboard,
      openDashboard,
      openResource,
      openTree,
      reveal,
      setActiveKey,
      toggleExpand,
      treeActions,
    ],
  );
}
