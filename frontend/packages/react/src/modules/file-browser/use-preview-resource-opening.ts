import { useMemo, type RefObject } from 'react';
import type { FileBrowserOpenResourceOptions } from './resource-navigation-types.js';

interface PreviewResourceOpeningOptions {
  requestUri: (uri: string) => string;
  identifyUri: (uri: string) => string;
  directoryUris: ReadonlySet<string>;
  openPath: (uri: string) => Promise<unknown>;
  setAnchor: (uri: string, anchor?: string) => void;
  cancelReveal: () => void;
  setPendingUri: (uri: string) => void;
  notifyUriChange: RefObject<(uri: string) => void>;
  navigationSequence: RefObject<number>;
}

export function usePreviewResourceOpening({
  requestUri,
  identifyUri,
  directoryUris,
  openPath,
  setAnchor,
  cancelReveal,
  setPendingUri,
  notifyUriChange,
  navigationSequence,
}: PreviewResourceOpeningOptions) {
  return useMemo(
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
        const directory = directoryUris.has(identifyUri(uri))
          ? uri
          : uri.slice(0, uri.lastIndexOf('/'));
        await openPath(directory);
      },
    [
      cancelReveal,
      openPath,
      setAnchor,
      directoryUris,
      identifyUri,
      requestUri,
      navigationSequence,
      notifyUriChange,
      setPendingUri,
    ],
  );
}
