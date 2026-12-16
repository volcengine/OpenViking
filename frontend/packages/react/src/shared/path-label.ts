/** Decode one URI segment for display only; never use the result as a resource key. */
export function decodePathLabel(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** Escapes that carry path identity; they stay escaped wherever a URI is used as a key. */
const IDENTITY_ESCAPE =
  /(\/|%(?:[01][\da-f]|2[13456789abcf]|3[abdf]|40|5[bcd]|7f))/i;

/** Decode readable URI text while preserving escapes that affect path identity. */
export function formatVikingUriLabel(uri: string): string {
  if (!uri.startsWith('viking://')) return uri;
  return uri
    .split(IDENTITY_ESCAPE)
    .map((part, index) => (index % 2 === 0 ? decodePathLabel(part) : part))
    .join('');
}

/**
 * Decode one URI path segment by the same rule the copied path uses, so a Markdown link and
 * the path copied from the tree always name the same resource: escapes that decide identity
 * stay escaped (`%2F`, `%23`, `%25`), everything else decodes literally (`%20` → space).
 *
 * 用与复制路径一致的规则解码单个 URI 路径段，保证正文链接与目录树复制出的路径指向同一
 * 资源：决定身份的转义保持原样（`%2F`、`%23`、`%25`），其余按字面解码（`%20` → 空格）。
 */
export function decodeUriSegment(segment: string): string {
  return segment
    .split(IDENTITY_ESCAPE)
    .map((part, index) => (index % 2 === 0 ? decodePathLabel(part) : part))
    .join('');
}
