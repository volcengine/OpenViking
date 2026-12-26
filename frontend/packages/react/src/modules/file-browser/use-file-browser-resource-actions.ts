import { listingRow } from '../../shared/directory-tree/rows.js';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import type { FileBrowserActions } from './file-browser-state-types.js';
import { dashboardKey } from './dashboard-model.js';
import { useStableCallback } from './use-stable-callback.js';
import { checkNavigationRoot } from './use-file-browser-root-check.js';
import { type Options } from './file-browser-resource-options.js';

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
  tree: { dirs, rows, open: openTree, cancelReveal, reveal, toggleExpand },
  treeActions,
  requestUri,
  openResource,
  navigationSequenceRef,
  onAnchorChange,
  inRoot,
  rootCheck,
  callerSignal,
  confirmNavigation,
  setActiveKey,
  selectUri,
  onSelect,
}: Options) {
  const chooseUri = useStableCallback(selectUri);
  const isActiveUri = useStableCallback((uri: string) => uri === activeUri);
  const notifySelect = useStableCallback(
    (row: Parameters<FileBrowserActions['select']>[0]) => onSelect?.(row),
  );
  const findCurrentRow = useStableCallback((id: string, listingUri?: string) =>
    listingUri
      ? listingRow(dirs[listingUri], id)
      : rows.find((row) => row.id === id),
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
  const cancelRootCheck = useCallback(
    () => rootCheck.current?.abort(),
    [rootCheck],
  );
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      navigationSequence.current += 1;
      cancelRootCheck();
    };
  }, [navigationSequence, cancelRootCheck]);
  const navigateResource = useCallback<FileBrowserActions['openResource']>(
    async (resource, options, onSelected) => {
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
      onSelected?.(uri);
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
      select: async (row, listingUri) => {
        if (row.disabled || row.selectable === false) {
          return;
        }
        const { allowed: leave } = confirmNavigation(row.uri);
        const sequence = navigationSequence.current;
        if (row.uri === activeUri) {
          notifySelect(row);
          if (!isOpen && row.type === 'directory') void openTree(row.uri);
          return;
        }

        const target =
          leave === true
            ? row
            : (await leave) && findCurrentRow(row.id, listingUri);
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
        chooseUri(target.uri, target);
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
        const { allowed: leave, current: valid } = confirmNavigation(
          uri,
          isOpen && uri === activeUri ? undefined : 'dashboard',
        );
        if (leave === true && valid()) {
          cancelReveal();
          openDashboard(uri);
        } else if (typeof leave !== 'boolean') {
          void leave.then(
            (confirmed) => {
              if (confirmed && valid()) {
                cancelReveal();
                openConfirmedDashboard(uri);
              }
            },
            () => {
              /* A failed leave check keeps the existing resource. */
            },
          );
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
      confirmNavigation,
      findCurrentRow,
      isOpen,
      navigateResource,
      navigationSequence,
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
