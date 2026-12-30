import {
  markdownRange,
  readMarkdownSource,
  walkMarkdown,
} from './markdown-source.js';
import { resolveRelativeResource, splitTarget } from './resource-path.js';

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
    const { path } = splitTarget(node.url);
    // 保留原文中的查询串和锚点，跳过数字实体（如 &#40;）内部的 #。
    const suffix =
      path === node.url
        ? -1
        : raw.search(/\?|(?<!&)#|#(?!(?:x[\da-f]+|\d+);)/i);
    links.push({
      start: end - raw.length,
      end,
      absolute,
      path,
      suffix: suffix < 0 ? node.url.slice(path.length) : raw.slice(suffix),
    });
  });
  return links;
}

// 保留已有转义和可直接用于路径的标点，只编码会改变 Markdown 或 URI 含义的字符。
function markdownPath(path: string) {
  return path.replace(/%[\da-f]{2}|[\p{Cc} %#?()<>[\]\\`"]/giu, (char) =>
    char.length > 1
      ? char
      : '%' + char.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'),
  );
}

export function copyOverviewText(text: string, directory: string) {
  let result = '';
  let offset = 0;
  for (const link of overviewLinks(text)) {
    if (link.absolute) continue;
    const { start, end, path, suffix } = link;
    const absolute = resolveRelativeResource(
      directory,
      path,
      false,
      (segment) => segment.replace(/%2e/gi, '.'),
    );
    result += text.slice(offset, start) + markdownPath(absolute) + suffix;
    offset = end;
  }
  return result + text.slice(offset);
}
