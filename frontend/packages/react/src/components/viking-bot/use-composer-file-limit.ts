import { useCallback } from 'react';
import type { ComposerViewProps } from './types.js';

export function useComposerFileLimit(
  locked: boolean,
  onAddFiles: ComposerViewProps['onAddFiles'],
  remaining: number,
) {
  /** 按剩余额度截断并上报文件。 */
  return useCallback(
    (files: readonly File[]) => {
      if (!locked && files.length && remaining) {
        onAddFiles?.(files.slice(0, remaining));
      }
    },
    [locked, onAddFiles, remaining],
  );
}
