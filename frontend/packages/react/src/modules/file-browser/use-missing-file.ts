import { isOvClientError } from '../../client/errors.js';
import { useRef, useEffect } from 'react';
import type { FileBrowserProps } from './types.js';

export function useMissingFile(
  scope: string,
  previewUri: string | null,
  previewError: Error | null | undefined,
  refreshGeneration: number,
  onNavigate: FileBrowserProps['onNavigate'],
) {
  const lastError = useRef<string | undefined>(undefined);
  // Report the missing file once per lookup, even when its callback or a
  // derived permission error is recreated. A successful load rearms reporting.
  useEffect(() => {
    if (
      !onNavigate ||
      !previewUri ||
      !isOvClientError(previewError) ||
      (previewError.code !== 'NOT_FOUND' && previewError.code !== 'HTTP_404')
    ) {
      lastError.current = undefined;
      return;
    }
    const key = JSON.stringify([
      scope,
      previewUri,
      refreshGeneration,
      previewError.name,
      previewError.message,
    ]);
    if (key === lastError.current) return;
    lastError.current = key;
    onNavigate({ kind: 'missing', uri: previewUri });
  }, [onNavigate, previewUri, previewError, scope, refreshGeneration]);
}
