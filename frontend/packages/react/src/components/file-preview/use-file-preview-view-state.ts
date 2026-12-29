import { useCallback, useMemo, useState } from 'react';
import type {
  ViewerHandle,
  ViewerViewModeOption,
} from '@openviking/agentic-ui/file-viewer/core';
import type { FilePreviewViewMode } from './types.js';

/** Scope viewer handles to the level and keep the view mode within the same tab. */
export function useFilePreviewViewState(
  identity: string,
  modeIdentity = identity,
) {
  const [previous, setPrevious] = useState({ identity, modeIdentity });
  const [viewMode, setViewMode] = useState<FilePreviewViewMode>('preview');
  const [viewModes, setViewModes] = useState<readonly string[]>();
  // Each render identity owns its container: abandoned renders and late cleanup
  // must never mutate the handle of the viewer that remains committed.
  const viewerHandle = useMemo<{
    identity: string;
    current: ViewerHandle | null;
  }>(() => ({ identity, current: null }), [identity]);
  if (
    previous.identity !== identity ||
    previous.modeIdentity !== modeIdentity
  ) {
    setPrevious({ identity, modeIdentity });
    if (previous.modeIdentity !== modeIdentity) {
      setViewMode('preview');
    }
    setViewModes(undefined);
  }
  const onHandleChange = useCallback(
    (handle: ViewerHandle | null) => {
      viewerHandle.current = handle;
    },
    [viewerHandle],
  );
  const onViewModesChange = useCallback(
    (modes: readonly ViewerViewModeOption[]) => {
      const next = modes.map((mode) => mode.value);
      setViewModes((current) =>
        current?.join() === next.join() ? current : next,
      );
    },
    [],
  );
  return {
    viewMode,
    setViewMode,
    viewModes,
    setViewModes,
    viewerHandle,
    onHandleChange,
    onViewModesChange,
  };
}
