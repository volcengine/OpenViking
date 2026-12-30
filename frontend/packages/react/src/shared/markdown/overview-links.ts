import {
  markdownRange,
  readMarkdownSource,
  walkMarkdown,
} from './markdown-source.js';
import {
  ENCODED_PATH_QUERY,
  resolveAbsoluteResource,
  resolveRelativeResource,
  splitTarget,
} from './resource-path.js';

interface OverviewLink {
  start: number;
  end: number;
  absolute: boolean;
  path: string;
  suffix: string;
}

/** 只取 Markdown 链接的目标范围，保留原文中的标签、标题、换行及代码示例。 */
export function overviewLinks(text: string) {
  const links: OverviewLink[] = [];
  if (!text.includes('](')) return links;
  const { root, source, bodyStart } = readMarkdownSource(text);
  walkMarkdown(root, (node) => {
    if (node.type !== 'link' || !node.url) return;
    const absolute = /^viking:\/\//i.test(node.url);
    if (!absolute && /^(?:[a-z][\w+.-]*:|[?#]|\/\/)/i.test(node.url)) return;
    const range = markdownRange(node);
    if (!range) return;
    const labelEnd =
      node.children.at(-1)?.position?.end.offset ?? range.start + 1;
    const destination =
      /^\]\(\s*(?:<((?:\\.|[^>\\])+)>|((?:\\.|[^\s\\])+?)(?=\s|\)$))/.exec(
        source.slice(labelEnd, range.end),
      );
    if (!destination) return;
    const raw = destination[1] ?? destination[2];
    const end =
      bodyStart + labelEnd + destination[0].length - Number(!!destination[1]);
    const { path, encodedPath } = splitTarget(node.url);
    // Markdown may decode a delimiter before the first literal ? or #.
    // Use the decoded delimiter but keep escapes and entities in the tail.
    const delimiter =
      /&(?:quest|num|#0*(?:35|63)|#[xX]0*(?:23|3[fF]));|\?|(?<!&)#|#(?!(?:[xX][\da-fA-F]+|\d+);)/.exec(
        raw,
      );
    const suffix =
      path === node.url || !delimiter
        ? node.url.slice(path.length)
        : node.url[path.length] +
          raw.slice(delimiter.index + delimiter[0].length);
    links.push({
      start: end - raw.length,
      end,
      absolute,
      path: absolute ? resolveAbsoluteResource(path, encodedPath) : path,
      suffix,
    });
  });
  return links;
}

// 与预览使用同一个解析结果。若旧绝对 URI 规则会把 %23 等保留为字面量，
// 则显式声明路径按文件名编码。未标记的历史链接沿用原来的资源身份。
function markdownTarget(uri: string, suffix: string) {
  const path = uri.replace(
    /[\p{Cc} %#?()<>[\]\\`"&]/gu,
    (char) =>
      '%' + char.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'),
  );
  if (resolveAbsoluteResource(path) === uri) return path + suffix;
  // 避免查询以 copy; 等文本开头时，拼出的 &copy; 被 Markdown 当作实体。
  const tail = suffix.startsWith('?') ? '&amp;' + suffix.slice(1) : suffix;
  return path + '?' + ENCODED_PATH_QUERY + tail;
}

export function copyOverviewText(text: string, directory: string) {
  let result = '';
  let offset = 0;
  for (const link of overviewLinks(text)) {
    if (link.absolute) continue;
    const { start, end, path, suffix } = link;
    const uri = resolveRelativeResource(directory, path, false);
    result += text.slice(offset, start) + markdownTarget(uri, suffix);
    offset = end;
  }
  return result + text.slice(offset);
}
