import { OV_PATHS } from '../../client/paths.js';
import type { OvClient, OvRequestOptions } from '../../client/types.js';
import type { FilePreviewFileTab } from '../../components/file-preview/index.js';
import { loadPage, PAGE_SIZE } from '../../shared/directory-tree/fs-page.js';
import { nameFromUri } from '../../shared/directory-tree/rows.js';
import { decodePathLabel } from '../../shared/path-label.js';
import { mimeTypeOf, withPreviewMimeType } from './fs-file-kind.js';

type Gallery = Awaited<
  ReturnType<NonNullable<FilePreviewFileTab['loadImageGallery']>>
>;

export async function loadImageGallery(
  client: OvClient,
  uri: string,
  options: OvRequestOptions,
  signal: AbortSignal,
): Promise<Gallery> {
  const parent = uri.slice(0, uri.lastIndexOf('/'));
  if (!parent.startsWith('viking://')) return [];
  const seen = new Set<string>();
  const images: Array<Gallery[number]> = [];
  const listingSignal = options.signal
    ? AbortSignal.any([options.signal, signal])
    : signal;
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const page = await loadPage(client, parent, offset, listingSignal, options);
    const previousSize = seen.size;
    for (const entry of page.entries) {
      if (seen.has(entry.uri)) continue;
      seen.add(entry.uri);
      const name = nameFromUri(entry.uri);
      const mime = mimeTypeOf(name);
      if (entry.isDir || !mime.startsWith('image/')) continue;
      images.push({
        key: entry.uri,
        name: decodePathLabel(name),
        async load(signal) {
          const blob = await client.request<Blob>({
            method: 'GET',
            path: OV_PATHS.contentDownload,
            query: { uri: entry.uri },
            responseType: 'blob',
            options: {
              ...options,
              signal: options.signal
                ? AbortSignal.any([options.signal, signal])
                : signal,
            },
          });
          return withPreviewMimeType(blob, mime);
        },
      });
    }
    if (!page.hasMore || previousSize === seen.size) break;
  }
  return images.sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { numeric: true }),
  );
}
