import { useEffect, useMemo, useState } from 'react';
import type { FilePreviewSource } from './types.js';

export function useMediaSource(
  source: FilePreviewSource,
  kind: 'image' | 'video',
  loading: boolean,
) {
  const blob = useMemo(() => {
    if (loading) {
      return undefined;
    }
    return typeof source.content === 'string'
      ? new Blob([source.content], {
          type:
            kind === 'image' && /svg/i.test(source.fileType || source.fileName)
              ? 'image/svg+xml'
              : source.file?.type,
        })
      : source.file;
  }, [
    source.content,
    source.file,
    source.fileType,
    source.fileName,
    kind,
    loading,
  ]);
  const sourceUrl = loading ? undefined : source.url;
  const owner = useMemo(() => ({ blob, url: sourceUrl }), [blob, sourceUrl]);
  const [resolved, setResolved] = useState<{
    owner: typeof owner;
    url: string;
  }>();
  // Blob URLs belong to this committed source; release them on replacement/unmount.
  // URL sources are used directly and never revoked by the component.
  useEffect(() => {
    if (!blob) {
      return;
    }
    const url = URL.createObjectURL(blob);
    setResolved({ owner, url });
    return () => URL.revokeObjectURL(url);
  }, [blob, owner]);
  const url = blob
    ? resolved?.owner === owner
      ? resolved.url
      : undefined
    : sourceUrl;
  return { owner, url, blob };
}
