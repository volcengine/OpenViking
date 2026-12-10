import { OV_PATHS } from '../../client/paths.js';
import type { OvClient, OvRequestOptions } from '../../client/types.js';
import type { FilePreviewFileTab } from '../../components/file-preview/index.js';
import { mimeTypeOf, withPreviewMimeType } from './fs-file-kind.js';

export function createPreviewImageResolver(
  client: OvClient,
  uri: string,
  directory: boolean,
  options: OvRequestOptions,
): NonNullable<FilePreviewFileTab['resolveImage']> {
  // A stored name may contain `#` or `?` literally (`Finance#Q4`), and those characters
  // would start a fragment or query if the base went through `new URL` unescaped. Escape
  // the base's own segments and leave the image source untouched: only it may carry real
  // URL syntax.
  //
  // 存储名可以字面包含 `#` 或 `?`（如 `Finance#Q4`），若基准直接交给 `new URL`，这些字符
  // 会被当成片段或查询的起点。这里转义基准自身的段，图片链接保持原样：只有它可以携带
  // 真正的 URL 语法。
  const storedPath = directory ? `${uri.replace(/\/$/, '')}/` : uri;
  const pathStart = storedPath.indexOf('/', 'viking://'.length);
  const base =
    pathStart < 0
      ? storedPath
      : `${storedPath.slice(0, pathStart)}${storedPath
          .slice(pathStart)
          .split('/')
          .map(encodeURIComponent)
          .join('/')}`;
  const pending = new Map<string, Promise<string>>();
  return async (src) => {
    if (/^(?:https?:|data:image\/|blob:|\/\/)/i.test(src))
      return Promise.resolve(src);
    const target = new URL(src, base);
    const path = target.pathname
      .split('/')
      .map((segment) => {
        try {
          return decodeURIComponent(segment);
        } catch {
          return segment;
        }
      })
      .join('/');
    const type = mimeTypeOf(path);
    if (target.protocol !== 'viking:' || !type.startsWith('image/')) {
      throw new Error('Unsupported image source');
    }
    const imageUri = `viking://${target.host}${path}`;
    const existing = pending.get(imageUri);
    if (existing) return existing;
    const request = readPreviewImage(client, imageUri, type, options).catch(
      (error: unknown) => {
        pending.delete(imageUri);
        throw error;
      },
    );
    pending.set(imageUri, request);
    return request;
  };
}

export function readPreviewImage(
  client: OvClient,
  uri: string,
  type: string,
  options: OvRequestOptions,
): Promise<string> {
  return client
    .request<Blob>({
      method: 'GET',
      path: OV_PATHS.contentDownload,
      query: { uri },
      responseType: 'blob',
      options,
    })
    .then((blob) => withPreviewMimeType(blob, type))
    .then(
      (blob) =>
        new Promise<string>((resolve, reject) => {
          // A data URL does not leave an object URL alive after the tab is closed.
          const reader = new FileReader();
          reader.onload = () => {
            if (typeof reader.result === 'string') resolve(reader.result);
            else reject(new Error('Invalid image data'));
          };
          reader.onerror = () =>
            reject(new Error(reader.error?.message ?? 'Could not read image'));
          reader.readAsDataURL(blob);
        }),
    );
}
