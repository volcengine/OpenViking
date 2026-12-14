import {
  markdownComments,
  markdownRange,
  readMarkdownSource,
} from '../../shared/markdown/markdown-source.js';
import { startsCommentLine } from './fs-comment-trailers.js';

const marker = /<!--\s*CONFLICTS_CONTENT(?![\p{L}\p{N}_])/gu;
// The service reserializes conflict records. Mark the separator outside that comment.
const separator = '\n<!-- OPENVIKING_WIKI_BODY_SEPARATOR v1 -->';

type Payload = { text: string; start: number };

/** Record the body boundary before the service appends the current conflict history. */
export function markWikiBodyEnd(body: string) {
  return body + separator;
}

function readPayload(source: string, start: number, end: number): Payload {
  const text = source.slice(start, end);
  return {
    text: text.trim(),
    start: start + text.length - text.trimStart().length,
  };
}

function readSeparatedWikiFooter(content: string, start: number) {
  const blocks: Payload[] = [];
  const footerStart = start + separator.length;
  let cursor = footerStart;
  for (const match of content.slice(footerStart).matchAll(marker)) {
    const blockStart = footerStart + match.index;
    if (blockStart < cursor) continue;
    const gap = content.slice(cursor, blockStart);
    if ((blocks.length ? gap.replaceAll(separator, '') : gap).trim())
      return undefined;
    const payloadStart = blockStart + match[0].length;
    const close = content.indexOf('-->', payloadStart);
    if (close < 0) return undefined;
    blocks.push(readPayload(content, payloadStart, close));
    cursor = close + 3;
  }
  if (content.slice(cursor).trim()) return undefined;
  return { document: content.slice(0, start), blocks };
}

function splitSeparatedWikiFooter(content: string) {
  // Old writes can leave another separator between conflict comments.
  for (
    let start = content.indexOf(separator);
    start >= 0;
    start = content.indexOf(separator, start + separator.length)
  ) {
    const footer = readSeparatedWikiFooter(content, start);
    if (footer) return footer;
  }
  return undefined;
}

export function removeWikiFooterSeparator(footer: string) {
  const original = footer.startsWith(separator)
    ? footer.slice(separator.length).trimStart()
    : footer;
  return original.replaceAll(separator, '');
}

export function joinWikiBodyAndFooter(body: string, footer: string) {
  if (!footer) return body;
  const originalFooter = removeWikiFooterSeparator(footer);
  const combined = body + originalFooter;
  const split = splitWikiMetadata(combined);
  if (split.complete && split.payloads.length && split.document === body)
    return combined;
  return markWikiBodyEnd(body) + '\n' + originalFooter;
}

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
  const separated = splitSeparatedWikiFooter(content);
  if (separated && !separated.blocks.length) {
    return {
      document: separated.document,
      payloads: [],
      blocks: [],
      complete: true,
    };
  }
  let document = separated?.document ?? content;
  const blocks = separated?.blocks ?? [];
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
      { start: number; payload: Payload; closed: boolean } | undefined;
    for (const match of source.matchAll(marker)) {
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
      const payload = readPayload(
        document,
        bodyStart + afterMarker,
        closed ? bodyStart + close : document.length,
      );
      trailer = { start, payload, closed };
      break;
    }
    if (!trailer) break;
    blocks.unshift(trailer.payload);
    complete &&= trailer.closed;
    document = document.slice(0, bodyStart + trailer.start);
  }
  return {
    document,
    payloads: blocks.map(({ text }) => text),
    blocks,
    complete,
  };
}
