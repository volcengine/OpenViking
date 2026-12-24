import type {
  FilePreviewDirectoryTab,
  FilePreviewFileTab,
} from '../../components/file-preview/index.js';
import { decodePathLabel, decodeUriSegment } from '../../shared/path-label.js';
import type { FileBrowserOpenResourceOptions } from './resource-navigation-types.js';

/** Split a Markdown target into its path, query and fragment parts. */
function splitTarget(target: string) {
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

/**
 * Resolve a relative target against the current resource's directory. A target starting
 * with `/` is rooted at the resource origin: `/guide.md` inside `resources/wiki` means
 * `resources/guide.md`.
 *
 * 相对目标在当前资源所在目录下解析。以 `/` 开头的目标从资源根起算：`resources/wiki`
 * 里的 `/guide.md` 指向 `resources/guide.md`。
 */
function resolveSegments(
  baseSegments: readonly string[],
  targetPath: string,
): string[] | undefined {
  const rooted = targetPath.startsWith('/');
  // `..` may climb back to the origin but not above it: `../../guide.md` from
  // `resources/wiki` lands on `guide.md`, the same resource the tree lists under the root.
  //
  // `..` 可以退回 origin，但不能越过它：`resources/wiki` 里的 `../../guide.md` 落到
  // `guide.md`，也就是目录树在根下列出的同一资源。
  const result = collapseDotSegments(
    rooted ? [] : baseSegments,
    (rooted ? targetPath.slice(1) : targetPath).split('/'),
    decodeRelativeSegment,
  );
  return result;
}

/**
 * Resolve Markdown resource links against their file or directory without letting URL
 * parsing rewrite either side. Two escape rules meet here: the base holds stored names
 * (`Finance#Q4`), while the target holds what the link author wrote. The arithmetic is done
 * on segments and the base is kept literal, so a link and the path copied from the tree
 * always name the same resource.
 *
 * 在基准资源上解析链接，且不让 URL 解析改写任何一侧。这里有两套转义规则：基准是存储名
 * （`Finance#Q4`），目标是链接作者写的原文。按段做算术、基准保持字面量，链接与从目录树
 * 复制出的路径因此始终指向同一资源。
 */
export async function openPreviewLink(
  tab: FilePreviewDirectoryTab | FilePreviewFileTab,
  target: string,
  openResource: (
    uri: string,
    options?: FileBrowserOpenResourceOptions,
  ) => Promise<boolean>,
): Promise<void> {
  if (!target.trim()) return;
  const { path: targetPath, anchor } = splitTarget(target);
  const options = anchor ? { anchor } : undefined;
  const current = tab.kind === 'file' ? tab.source.path : undefined;

  // A query-only target (`?view=full`, with or without a fragment) names the current
  // resource: there is no path to resolve, so it must not fall back to the directory. A
  // directory summary works the same way — the fragment targets the summary on screen.
  //
  // 只有查询串的目标（`?view=full`，带不带片段都一样）指当前资源：没有路径可解析，
  // 因此不能退回目录。目录摘要同理——片段指向屏幕上那一级摘要。
  if (!targetPath) {
    const resource = current ?? tab.key;
    await openResource(resource, options);
    return;
  }

  if (/^viking:\/\//i.test(targetPath)) {
    const pathStart = targetPath.indexOf('/', 'viking://'.length);
    if (pathStart < 0) {
      // The origin alone is the root resource. `viking://` must stay exact: the tree matches
      // the root by that literal value, and `viking:///` normalizes to something else.
      //
      // 只有源即为根资源。`viking://` 必须保持原样：目录树按该字面值识别根。
      await openResource(targetPath, options);
      return;
    }
    const origin = targetPath.slice(0, pathStart);
    // An absolute target is a resource address, so its escapes decide identity: `%2F`,
    // `%23` and `%25` stay escaped, matching what the tree copies.
    //
    // 绝对目标是资源地址，其转义决定身份：`%2F`、`%23`、`%25` 保持转义，与目录树复制
    // 出的路径一致。
    const segments = collapseDotSegments(
      [],
      targetPath.slice(pathStart).split('/'),
      decodeUriSegment,
    );
    await openResource(
      segments.length ? `${origin}/${segments.join('/')}` : origin,
      options,
    );
    return;
  }

  const uri = current ?? tab.key;
  const pathStart = uri.indexOf('/', 'viking://'.length);
  const origin = pathStart < 0 ? uri : uri.slice(0, pathStart);
  const basePath = pathStart < 0 ? '' : uri.slice(pathStart);
  // A file's own name is not part of the base: relative links resolve from its directory.
  const baseSegments = basePath
    .split('/')
    .filter(Boolean)
    .slice(0, tab.kind === 'file' ? -1 : undefined);
  const segments = resolveSegments(baseSegments, targetPath);
  if (!segments) return;
  await openResource(
    segments.length ? `${origin}/${segments.join('/')}` : origin,
    options,
  );
}
