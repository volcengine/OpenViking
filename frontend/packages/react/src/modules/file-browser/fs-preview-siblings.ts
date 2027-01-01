import { OV_PATHS } from '../../client/paths.js';
import type { OvClient, OvRequestOptions } from '../../client/types.js';
import { PAGE_SIZE } from '../../shared/directory-tree/fs-page.js';
import type { FsEntry } from '../../shared/directory-tree/types.js';

export async function listPreviewSiblings(
  client: OvClient,
  uri: string,
  options: OvRequestOptions,
) {
  const slash = uri.lastIndexOf('/');
  if (slash < 'viking://'.length) {
    return [];
  }
  const parent = uri.slice(0, slash);
  const files = new Map<string, FsEntry>();
  let offset = 0;
  while (true) {
    options.signal?.throwIfAborted();
    const page = await client.requestEnvelope<FsEntry[]>({
      method: 'GET',
      path: OV_PATHS.fsLs,
      query: {
        uri: parent,
        output: 'agent',
        include_abstract: false,
        node_limit: PAGE_SIZE,
        offset,
      },
      options,
    });
    const entries = page.result ?? [];
    for (const entry of entries) {
      if (
        !entry.isDir &&
        entry.access !== 'denied' &&
        entry.access !== 'container'
      ) {
        files.set(entry.uri, entry);
      }
    }
    if (!page.hasMore || !entries.length) {
      break;
    }
    offset += entries.length;
  }
  return [...files.keys()];
}
