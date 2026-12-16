import { isSystemUri } from '../../shared/resource-uri.js';
import type { OvClient, OvRequestOptions } from '../../client/types.js';
import type { FilePreviewDirectoryTab } from '../../components/file-preview/index.js';
import type { ReadDashboardHint } from './dashboard-resource.js';
import type { DirectorySummary } from './fs-model.js';
import { createPreviewImageResolver as previewImages } from './fs-preview-images.js';
import { readDirectory } from './fs-read-directory.js';
import { readFile } from './fs-read-file.js';
import type { WikiSaveStatusHandler } from './fs-file-editing.js';
import { toSystemDirectoryTab } from './fs-system-directory-tab.js';

export type PreviewDirectoryState = {
  uri: string;
  summary: DirectorySummary;
  resolveImage: FilePreviewDirectoryTab['resolveImage'];
};

export function toPreviewDirectoryState(
  client: OvClient,
  uri: string,
  summary: DirectorySummary,
  options: OvRequestOptions,
): PreviewDirectoryState {
  return {
    uri,
    summary,
    resolveImage: previewImages(client, uri, true, options),
  };
}

export async function loadPreviewPayload({
  api,
  uri,
  options,
  isDir,
  openParent,
  onSaved,
  onStatus,
  readDashboardHint,
  bodyCache,
  onStaleDraft,
}: {
  api: OvClient;
  uri: string;
  options: OvRequestOptions;
  isDir: boolean;
  openParent?: Parameters<typeof readFile>[3];
  onSaved: () => void;
  onStatus: WikiSaveStatusHandler;
  readDashboardHint?: ReadDashboardHint;
  bodyCache?: Parameters<typeof readFile>[7];
  onStaleDraft: () => Error;
}) {
  if (isDir) {
    return isSystemUri(uri)
      ? { tab: toSystemDirectoryTab(uri, openParent) }
      : { summary: await readDirectory(api, uri, options) };
  }
  return readFile(
    api,
    uri,
    options,
    openParent,
    onSaved,
    onStatus,
    readDashboardHint,
    bodyCache,
    onStaleDraft,
  );
}
