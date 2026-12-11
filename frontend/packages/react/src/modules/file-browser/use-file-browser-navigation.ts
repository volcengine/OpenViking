import { useRef } from 'react';
import { useOvSignal } from '../../client/provider.js';
import { useStableCallback } from './use-stable-callback.js';
import { usePreviewResourceOpening } from './use-preview-resource-opening.js';
import type { useFsTree } from './use-fs-tree.js';

export function useFileBrowserNavigation({
  tree,
  activeUri,
  requestUri,
  setAnchor,
  confirmLeave,
  setPendingUri,
  onUriChange,
}: {
  tree: ReturnType<typeof useFsTree>;
  activeUri: string | null;
  requestUri: (uri: string) => string;
  setAnchor: (uri: string, anchor?: string) => void;
  confirmLeave: () => boolean | Promise<boolean>;
  setPendingUri: (uri: string) => void;
  onUriChange: (uri: string) => void;
}) {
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
  const { openPath, identifyUri } = tree;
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
  const openResource = usePreviewResourceOpening({
    requestUri,
    identifyUri,
    directoryUris: tree.directoryUris,
    openPath,
    setAnchor,
    cancelReveal,
    setPendingUri,
    notifyUriChange,
    navigationSequence,
  });
  // The actions object is what the preview pane actually calls, so the anchor must be
  // recorded there too; `openResource` above serves the host-facing handle.
  //
  // 预览面板实际调用的是 actions 对象，锚点也要在那里记录；上面的 `openResource`
  // 服务的是宿主句柄。
  const recordAnchor = useStableCallback((uri: string, anchor?: string) => {
    setAnchor(uri, anchor);
  });
  return {
    openResource,
    openParent,
    confirmNavigation,
    providerSignal,
    rootCheck,
    cancelReveal,
    recordAnchor,
    navigationSequence,
    selectUri: (uri: string) => {
      setPendingUri(uri);
      notifyUriChange.current(uri);
    },
  };
}
