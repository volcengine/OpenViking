import { useCallback } from 'react';
import type { VikingBotComposerProps } from './types.js';

export function useComposerFileLimit(
  locked: boolean,
  onFilesAdded: VikingBotComposerProps['onFilesAdded'],
  remaining: number,
) {
  /** 按剩余额度截断并上报文件。 */
  return useCallback(
    (files: readonly File[]) => {
      if (!locked && files.length && remaining) {
        onFilesAdded?.(files.slice(0, remaining));
      }
    },
    [locked, onFilesAdded, remaining],
  );
}
