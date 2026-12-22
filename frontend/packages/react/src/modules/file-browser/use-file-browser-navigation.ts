import { toError } from '../../shared/request/fs-errors.js';
import { useLayoutEffect, useRef } from 'react';
import { useOvSignal } from '../../client/provider.js';
import { useStableCallback } from './use-stable-callback.js';
import { usePreviewResourceOpening } from './use-preview-resource-opening.js';
import type { useFsTree } from './use-fs-tree.js';

export function useFileBrowserNavigation({
  tree,
  scope,
  activeUri,
  requestUri,
  setAnchor,
  confirmLeave,
  setPendingUri,
  onUriChange,
}: {
  scope: string;
  tree: ReturnType<typeof useFsTree>;
  activeUri: string | null;
  requestUri: (uri: string) => string;
  setAnchor: (uri: string, anchor?: string) => void;
  confirmLeave: (
    current: () => boolean,
    tab: boolean,
  ) => boolean | Promise<boolean>;
  setPendingUri: (uri: string) => void;
  onUriChange: import('./file-browser-state-types.js').UseFileBrowserOptions['onUriChange'];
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
  const { openPath, identifyUri } = tree;
  const navigationSequence = useRef(0);
  const pending = useRef<{ cancel: () => void } | undefined>(undefined);
  // An external route change, identity change or unmount retires even an
  // unanswered host prompt. A selected row may commit before its reveal.
  useLayoutEffect(
    () => () => {
      navigationSequence.current++;
      pending.current?.cancel();
      rootCheck.current?.abort();
    },
    [scope, activeUri],
  );
  const confirmNavigation = useStableCallback(
    (target: string, mode?: 'tab' | 'dashboard') => {
      const sequence = ++navigationSequence.current;
      pending.current?.cancel();
      rootCheck.current?.abort();
      const current = () => sequence === navigationSequence.current;
      const decision =
        !mode && target === activeUri
          ? true
          : confirmLeave(current, mode === 'tab');
      if (typeof decision === 'boolean') return { allowed: decision, current };
      // Settle a retired command without waiting for its old host dialog.
      const allowed = new Promise<boolean>((resolve, reject) => {
        const cancel = () => {
          if (pending.current?.cancel === cancel) pending.current = undefined;
          resolve(false);
        };
        if (current()) pending.current = { cancel };
        else resolve(false);
        decision.then(
          (value) => {
            if (pending.current?.cancel === cancel) pending.current = undefined;
            resolve(value && current());
          },
          (error) => {
            if (pending.current?.cancel === cancel) pending.current = undefined;
            if (current()) reject(toError(error));
            else resolve(false);
          },
        );
      });
      return { allowed, current };
    },
  );
  const openParent = useStableCallback(async (uri: string) => {
    const { allowed, current } = confirmNavigation(uri);
    if ((allowed !== true && !(await allowed)) || !current()) return;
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
    selectUri: (
      uri: string,
      row?: import('../../components/file-tree/index.js').FileTreeEntryRow,
    ) => {
      setPendingUri(uri);
      notifyUriChange.current(uri, row);
    },
  };
}
