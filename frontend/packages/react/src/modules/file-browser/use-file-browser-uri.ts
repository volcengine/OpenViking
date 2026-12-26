import type { FileTreeEntryRow } from '../../components/file-tree/index.js';
import { useCallback, useRef, useState, useLayoutEffect } from 'react';
import type { FileBrowserProps } from './types.js';

/** Tracks the effective URI and the last selection reported to a controlled host. */
export function useFileBrowserUri(
  uri: FileBrowserProps['uri'],
  defaultUri: FileBrowserProps['defaultUri'],
  onNavigate: FileBrowserProps['onNavigate'],
) {
  // Controlled ownership is fixed on mount. Omitting a previously controlled
  // value keeps the last committed selection; null explicitly clears it.
  const [isControlled] = useState(uri !== undefined);
  const lastUri = useRef(uri);
  useLayoutEffect(() => {
    if (isControlled && uri !== undefined) lastUri.current = uri;
  }, [uri, isControlled]);
  const currentUri = isControlled
    ? uri === undefined
      ? (lastUri.current ?? null)
      : uri
    : (defaultUri ?? null);
  const reportedUri = useRef<string | undefined>(undefined);
  const changeUri = useCallback(
    (next: string | null, row?: FileTreeEntryRow) => {
      if (isControlled && onNavigate)
        reportedUri.current = next === uri ? undefined : (next ?? undefined);
      onNavigate?.(
        row
          ? {
              kind: 'row',
              uri: row.uri,
              entry: { name: row.name, type: row.type },
            }
          : { kind: 'resource', uri: next },
      );
    },
    [isControlled, onNavigate, uri],
  );

  const reselect = (row: FileTreeEntryRow) =>
    onNavigate?.({
      kind: 'reselect',
      uri: row.uri,
      entry: { name: row.name, type: row.type },
    });
  return { currentUri, isControlled, reportedUri, changeUri, reselect };
}
