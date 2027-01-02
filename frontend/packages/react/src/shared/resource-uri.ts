/** Normalize trailing slashes without changing the scheme root or home alias. */
export const normalizeResourceUri = (uri: string) =>
  uri === 'viking://' ? uri : uri.replace(/\/+$/, '');

/** Decode only the namespace, once; encoded path separators are not URI boundaries. */
function namespaceOfUri(uri: string) {
  const namespace = /^viking:\/\/([^/]+)/i.exec(uri.trim())?.[1];
  if (!namespace) return undefined;
  try {
    return decodeURIComponent(namespace).toLowerCase();
  } catch {
    return undefined;
  }
}

export function isSystemUri(uri: string) {
  return namespaceOfUri(uri) === 'system';
}

/**
 * 没有向量索引的命名空间：服务端在这些命名空间里只按文件系统处理，对标签、目录
 * 摘要和重建索引一律判为非法参数（400）。清单对齐后端 `namespace_policy.py` 的
 * `_FILE_ONLY_FLAT_SCOPES`。
 *
 * 它不等同于 `isSystemUri`：这些命名空间里的文件照常可读写，别拿它当只读判定。
 *
 * Namespaces without a vector index: the server treats them as plain filesystem
 * scopes and rejects tags, generated directory summaries and reindexing there as
 * invalid arguments (400). The list mirrors `_FILE_ONLY_FLAT_SCOPES` in the
 * backend's `namespace_policy.py`.
 *
 * It is not `isSystemUri`: files in these namespaces stay writable, so this must
 * not drive read-only decisions.
 */
const FILE_ONLY_NAMESPACES = new Set([
  'system',
  'buckets',
  'upload',
  'temp',
  'queue',
]);

export const isFileOnlyNamespaceUri = (uri: string) =>
  FILE_ONLY_NAMESPACES.has(namespaceOfUri(uri) ?? '');

export const HOME_URI = 'viking://~';
export const isHomeResourceUri = (uri: string) =>
  uri === HOME_URI || uri.startsWith(`${HOME_URI}/`);

/** Use canonical identity for comparisons only; requests keep their original spelling. */
export function resourceUriIdentity(uri: string, homeRoot?: string) {
  const normalized = normalizeResourceUri(uri);
  return homeRoot && isHomeResourceUri(normalized)
    ? `${homeRoot}${normalized.slice(HOME_URI.length)}`
    : normalized;
}

export const isUserResourceUri = (uri: string) =>
  uri === 'viking://user' || uri.startsWith('viking://user/');

export const needsHomeIdentity = (left: string, right: string) =>
  (isHomeResourceUri(left) && isUserResourceUri(right)) ||
  (isHomeResourceUri(right) && isUserResourceUri(left));

/** Resource targets permit only explicit resource or web navigation schemes. */
export function getResourceLinkHref(uri?: string): string | undefined {
  const href = uri?.trim();
  if (href === 'viking://') {
    return href;
  }
  if (
    href &&
    /^viking:\/\/[^\s\p{Cc}][^\p{Cc}\r\n\u2028\u2029]*$/iu.test(href)
  ) {
    return href;
  }
  return href && /^https?:\/\/[^\s]+$/i.test(href) ? href : undefined;
}
