import { isFileOnlyNamespaceUri } from '../../shared/resource-uri.js';
import type { OvClient, OvRequestOptions } from '../../client/types.js';
import type { FilePreviewDirectoryTab } from '../../components/file-preview/index.js';
import type { ReadDashboardHint } from './dashboard-resource.js';
import type { DirectorySummary } from './fs-model.js';
import { createPreviewImageResolver as previewImages } from './fs-preview-images.js';
import { readDirectory } from './fs-read-directory.js';
import { readFile } from './fs-read-file.js';
import type { WikiSaveStatusHandler } from './fs-file-editing.js';
import { toPlainDirectoryTab } from './fs-plain-directory-tab.js';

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
    // FILE_ONLY 命名空间没有可读的目录摘要：请求 abstract/overview 只会拿到 400，
    // 两级都失败后整个预览报错。给它一个没有摘要的页签，不把能力缺失变成错误。
    //
    // A FILE_ONLY namespace has no readable directory summary: asking for
    // abstract/overview only yields 400s, and with both levels failing the whole
    // preview errors out. Give it a tab without summaries instead of turning a
    // missing capability into a failure.
    return isFileOnlyNamespaceUri(uri)
      ? { tab: toPlainDirectoryTab(uri, openParent) }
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
