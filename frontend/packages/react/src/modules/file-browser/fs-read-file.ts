import {
  getStepWorker,
  isStep,
  STEP_BYTES,
} from '@openviking/agentic-ui/file-viewer/adapters/step';
import { isOvClientError } from '../../client/errors.js';
import { OV_PATHS } from '../../client/paths.js';
import type { OvClient, OvRequestOptions } from '../../client/types.js';
import type { FilePreviewFileTab } from '../../components/file-preview/index.js';
import {
  isBinaryFile,
  mimeTypeOf,
  toBinaryTab,
  withPreviewMimeType,
} from './fs-file-kind.js';
import { fileTypeIcon } from './fs-icon.js';
import { readFileContent } from './fs-read-content.js';
import { createPreviewImageResolver } from './fs-preview-images.js';
import {
  createFileEditing,
  type WikiSaveStatusHandler,
} from './fs-file-editing.js';
import { nameFromUri } from '../../shared/directory-tree/rows.js';
import { loadImageGallery } from './fs-image-gallery.js';
import { findVideoArtifacts, type VideoArtifacts } from './fs-video-details.js';
import { toFileTab } from './fs-model.js';
import type { ReadDashboardHint } from './dashboard-resource.js';
import type { CachedPreviewBody } from './preview-body-cache.js';

/** 读取正文的行数上限；读满即按截断处理。The line cap; a full read counts as truncated. */
export const MAX_LINES = 2000;

/**
 * 读文件并包装成页签。文本走 `content/read`，二进制走 `content/download` 取原始
 * 字节——前者把内容当文本返回，二进制文件经过它只会得到一串乱码，图片与 PDF
 * 因此永远渲染不出来。
 *
 * Reads a file into a tab. Text goes through `content/read` and binary files
 * through `content/download` for the raw bytes: the former returns content as
 * text, so a binary file only yields mojibake and images or PDFs never render.
 */
export async function readFile(
  client: OvClient,
  uri: string,
  options: OvRequestOptions,
  openParent?: (uri: string) => Promise<void>,
  onSave?: () => void,
  onWikiSaveStatus?: WikiSaveStatusHandler,
  readHint?: ReadDashboardHint,
  cache?: CachedPreviewBody,
  onStaleDraft?: () => Error,
): Promise<{
  tab: FilePreviewFileTab & { compileOutput?: boolean };
  videoArtifacts?: VideoArtifacts;
  resolveWikiTab?: () => Promise<
    (FilePreviewFileTab & { compileOutput?: boolean }) | undefined
  >;
}> {
  const name = nameFromUri(uri);
  const icon = fileTypeIcon(name);

  if (isStep(name)) {
    const unsupported: FilePreviewFileTab = {
      kind: 'file',
      key: uri,
      title: name,
      icon,
      operations: { openParent },
      source: { fileName: name, path: uri },
    };
    if (!getStepWorker()) return { tab: unsupported };
    try {
      const file = await client.request<Blob>({
        method: 'GET',
        path: OV_PATHS.contentDownload,
        query: { uri },
        responseType: 'blob',
        maxBlobBytes: STEP_BYTES,
        options,
      });
      return { tab: toBinaryTab(uri, name, file, icon, openParent) };
    } catch (error) {
      if (isOvClientError(error) && error.code === 'BLOB_TOO_LARGE')
        return { tab: unsupported };
      throw error;
    }
  }

  if (isBinaryFile(name)) {
    const mimeType = mimeTypeOf(name);
    const [blob, videoArtifacts] = await Promise.all([
      client.request<Blob>({
        method: 'GET',
        path: OV_PATHS.contentDownload,
        query: { uri },
        responseType: 'blob',
        options,
      }),
      mimeType.startsWith('video/')
        ? findVideoArtifacts(client, uri, options).catch(() => undefined)
        : undefined,
    ]);
    const typed = await withPreviewMimeType(blob, mimeType);
    const tab = toBinaryTab(uri, name, typed, icon, openParent);
    if (typed.type.startsWith('image/')) {
      tab.loadImageGallery = (signal) =>
        loadImageGallery(client, uri, options, signal);
    }
    return { tab, videoArtifacts };
  }

  const result = await readFileContent(
    client,
    uri,
    options,
    MAX_LINES,
    false,
    readHint,
    true,
    cache,
  );
  const resolveImage = createPreviewImageResolver(client, uri, false, options);
  const toTab = ({
    content,
    truncated,
    wiki,
    compileOutput,
  }: typeof result) => ({
    ...toFileTab({ uri }, content, MAX_LINES, icon, openParent, truncated),
    compileOutput,
    resolveImage,
    editing: createFileEditing(
      client,
      uri,
      name,
      options,
      onSave,
      wiki,
      onWikiSaveStatus,
      readHint,
      onStaleDraft,
    ),
  });
  const { resolveWiki } = result;
  return {
    tab: toTab(result),
    resolveWikiTab:
      resolveWiki &&
      (async () => {
        const wiki = await resolveWiki();
        if (wiki) {
          return toTab({ ...wiki, resolveWiki: undefined });
        }
      }),
  };
}
