import { decodePathLabel, decodeUriSegment } from '../path-label.js';

// 只在复制后的绝对链接必须按文件名解码时使用，查询参数不参与资源请求。
export const ENCODED_PATH_QUERY = 'ov_path_encoding=percent';

/** Split a Markdown target into its path, query and fragment parts. */
export function splitTarget(target: string) {
  const hashStart = target.indexOf('#');
  const hashEnd = hashStart < 0 ? target.length : hashStart;
  const queryStart = target.indexOf('?');
  // The query string is not part of the path: `guide.md?view=full` names `guide.md`. A `%3F`
  // inside a segment stays escaped, so a name that contains `?` still works.
  //
  // 查询串不属于路径：`guide.md?view=full` 指的是 `guide.md`。段内的 `%3F` 保持转义，
  // 因此名字里真的含 `?` 的文件仍然可用。
  const pathEnd =
    queryStart >= 0 && queryStart < hashEnd ? queryStart : hashEnd;
  return {
    path: target.slice(0, pathEnd),
    encodedPath:
      pathEnd < hashEnd &&
      target
        .slice(pathEnd + 1, hashEnd)
        .split('&')
        .includes(ENCODED_PATH_QUERY),
    anchor:
      hashStart < 0
        ? undefined
        : target.slice(hashStart + 1).trim() || undefined,
  };
}

/**
 * Decode one segment of a *relative* Markdown path. A relative path is the author's own
 * text, so every escape decodes literally (`%23` → `#`, `%25` → `%`, `%20` → space) and a
 * directory named `Finance#Q4` is reachable from `Finance%23Q4/guide.md`.
 *
 * `%2F` stays escaped because a segment is a single name: decoding it would split one name
 * into two path segments. The cost is that a name containing the three characters `%2F`
 * cannot be told apart here — the absolute-URI form still can.
 *
 * 解码相对 Markdown 路径的一个段。相对路径是作者自己写的文本，因此所有转义都按字面解码
 * （`%23` → `#`、`%25` → `%`、`%20` → 空格），名为 `Finance#Q4` 的目录可以从
 * `Finance%23Q4/guide.md` 打开。
 *
 * `%2F` 保持转义，因为一个段就是一个名字：解码它会把一个名字拆成两段路径。代价是名字里
 * 含 `%2F` 三个字符的情况在此无法区分——绝对 URI 形式仍可区分。
 */
const SEGMENT_SLASH = /(%2f)/i;

function decodeRelativeSegment(segment: string): string {
  return segment
    .split(SEGMENT_SLASH)
    .map((part, index) => (index % 2 === 0 ? decodePathLabel(part) : part))
    .join('');
}

/**
 * Decode every target segment before touching `.`/`..`, so `%2e%2e` is a dot segment. The
 * base is already a stored path and is never decoded here.
 *
 * 先逐段解码目标再处理 `.`/`..`：`%2e%2e` 因此是点段。base 本身已是存储路径，不在此解码。
 */
function collapseDotSegments(
  baseSegments: readonly string[],
  targetSegments: readonly string[],
  decodeSegment: (segment: string) => string,
): string[] {
  const result = [...baseSegments];
  for (const segment of targetSegments) {
    const decoded = decodeSegment(segment);
    if (!decoded || decoded === '.') continue;
    if (decoded === '..') {
      // Climbing above the origin stops at it: the origin itself is a valid resource.
      //
      // 越过 origin 的 `..` 停在 origin：origin 本身也是有效资源。
      result.pop();
      continue;
    }
    result.push(decoded);
  }
  return result;
}

/** 绝对 URI 保留标识资源身份的转义（如 %2F、%23 和 %25），根 URI 保持原样。 */
export function resolveAbsoluteResource(path: string, encodedPath = false) {
  const start = path.indexOf('/', 'viking://'.length);
  if (start < 0) return path;
  const origin = path.slice(0, start);
  const segments = collapseDotSegments(
    [],
    path.slice(start).split('/'),
    encodedPath ? decodeRelativeSegment : decodeUriSegment,
  );
  return segments.length ? `${origin}/${segments.join('/')}` : origin;
}

/** 路径以目录自身或文件所在目录为基准，根路径不能被 .. 越过。 */
export function resolveRelativeResource(
  uri: string,
  targetPath: string,
  isFile: boolean,
) {
  const start = uri.indexOf('/', 'viking://'.length);
  const origin = start < 0 ? uri : uri.slice(0, start);
  const base =
    start < 0 || targetPath.startsWith('/')
      ? []
      : uri.slice(start).split('/').filter(Boolean);
  if (isFile) base.pop();
  const segments = collapseDotSegments(
    base,
    targetPath.split('/'),
    decodeRelativeSegment,
  );
  return segments.length
    ? `${origin}${origin.endsWith('/') ? '' : '/'}${segments.join('/')}`
    : origin;
}
