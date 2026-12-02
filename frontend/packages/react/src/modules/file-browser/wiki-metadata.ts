import {
  markdownComments,
  markdownRange,
  readMarkdownSource,
} from '../../shared/markdown/markdown-source.js';
import { startsCommentLine } from './fs-comment-trailers.js';

// ATX headings end at the line break even when a valid trailer continues below it.
function startsInHeading(
  source: string,
  root: ReturnType<typeof readMarkdownSource>['root'],
  start: number,
) {
  return root.children.some((node) => {
    if (node.type !== 'heading') return false;
    const range = markdownRange(node);
    if (!range || start < range.start || start >= range.end) return false;
    const prefix = source.slice(range.start, start);
    const { root: line } = readMarkdownSource(
      `${prefix}<!-- CONFLICTS_CONTENT -->`,
    );
    return line.children.some(
      (block) =>
        block.type === 'heading' &&
        block.children.some(
          (part) =>
            part.type === 'html' &&
            markdownRange(part)?.start === prefix.length,
        ),
    );
  });
}

/** Separate reserved top-level Wiki trailers without requiring valid JSON. */
export function splitWikiMetadata(content: string) {
  const pattern = /<!--\s*CONFLICTS_CONTENT(?![\p{L}\p{N}_])/gu;
  let document = content;
  const payloads: string[] = [];
  let complete = true;
  for (;;) {
    if (!document.includes('CONFLICTS_CONTENT')) break;
    const { bodyStart, source, root } = readMarkdownSource(document);
    const comments = new Set(
      root.children
        .flatMap((node) =>
          node.type === 'paragraph' || node.type === 'heading'
            ? node.children.filter((child) => child.type === 'html')
            : node.type === 'html'
              ? [node]
              : [],
        )
        .flatMap((node) =>
          markdownComments(source, node).map(({ start }) => start),
        ),
    );
    let trailer:
      { start: number; payload: string; closed: boolean } | undefined;
    for (const match of source.matchAll(pattern)) {
      const start = match.index;
      const afterMarker = start + match[0].length;
      const close = source.indexOf('-->', afterMarker);
      const closed = close >= 0;
      if (
        closed
          ? source.slice(close + 3).trim()
          : !startsCommentLine(source, start)
      )
        continue;
      if (
        !comments.has(start) &&
        !(closed && startsInHeading(source, root, start))
      )
        continue;
      const payload = source
        .slice(afterMarker, closed ? close : undefined)
        .trim();
      trailer = { start, payload, closed };
      break;
    }
    if (!trailer) break;
    payloads.unshift(trailer.payload);
    complete &&= trailer.closed;
    document = document.slice(0, bodyStart + trailer.start);
  }
  return { document, payloads, complete };
}
