import type { FilePreviewTab } from '../../components/file-preview/index.js';

export function previewCharacterCount(
  directoryContent: string | undefined,
  hasDirectory: boolean,
  current: FilePreviewTab | undefined,
  uri: string | null,
) {
  if (hasDirectory) return (directoryContent ?? '').length;
  if (current?.key === uri && current.kind === 'file' && !current.loading) {
    return current.source.content?.length;
  }
}
