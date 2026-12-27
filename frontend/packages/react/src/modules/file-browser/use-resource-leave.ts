import { useCallback, useRef } from 'react';
import type { FilePreviewHandle } from '../../components/file-preview/index.js';
import type { FileBrowserProps } from './types.js';

export function useResourceLeave(
  confirmResourceLeave: NonNullable<
    FileBrowserProps['editing']
  >['confirmLeave'],
) {
  const previewRef = useRef<FilePreviewHandle>(null);
  const confirmLeave = useCallback(
    (current: () => boolean = () => true, tab = false) => {
      // FilePreview has already guarded the editor when reporting a tab change.
      const native = tab ? true : (previewRef.current?.confirmLeave() ?? true);
      const host = () => current() && (confirmResourceLeave?.() ?? true);
      return typeof native === 'boolean'
        ? native && host()
        : native.then((allowed) => allowed && host());
    },
    [confirmResourceLeave],
  );
  return { previewRef, confirmLeave };
}
