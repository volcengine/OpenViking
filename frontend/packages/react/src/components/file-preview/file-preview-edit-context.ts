import { createContext, useCallback, useContext, useRef } from 'react';
import type {
  FilePreviewActions,
  FilePreviewEditorAnnotation,
  FilePreviewFileTab,
} from './types.js';
import type { WikiConflict } from '../../shared/dashboard/wiki-conflict.js';

export type FilePreviewAnnotationLocator = (
  content: string,
  annotations: readonly FilePreviewEditorAnnotation[],
) => number | undefined;
export type FilePreviewAnnotationTarget =
  string | { first: true; locate?: FilePreviewAnnotationLocator };
type StartEditingAtAnnotation = (target?: FilePreviewAnnotationTarget) => void;
export type FilePreviewPanelActions = FilePreviewActions & {
  startEditingAtAnnotation: StartEditingAtAnnotation;
};

export const FilePreviewEditContext = createContext<{
  editFile:
    | ((
        matchText: string,
        record?: WikiConflict,
        snapshotContent?: string,
      ) => void)
    | null;
  repairFile?: (uri: string) => void;
  onFileReady: (key: string, startEditing?: StartEditingAtAnnotation) => void;
  resourceFileLinks?: boolean;
} | null>(null);

export function useFilePreviewReadyRef(
  fileTab: FilePreviewFileTab | undefined,
  { busy, canEdit, startEditingAtAnnotation }: FilePreviewPanelActions,
  editEnabled: boolean,
) {
  const panelRef = useRef<HTMLDivElement>(null);
  const onFileReady = useContext(FilePreviewEditContext)?.onFileReady;
  const readyKey = fileTab?.loading ? undefined : fileTab?.key;
  const edit =
    onFileReady && editEnabled && canEdit && !busy && !fileTab?.disabled
      ? startEditingAtAnnotation
      : undefined;
  // Continue the click when the target file panel attaches with its loaded tab.
  const attachPanel = useCallback(
    (node: HTMLDivElement | null) => {
      panelRef.current = node;
      if (node && readyKey !== undefined) onFileReady?.(readyKey, edit);
    },
    [edit, onFileReady, readyKey],
  );
  return { panelRef, attachPanel };
}
