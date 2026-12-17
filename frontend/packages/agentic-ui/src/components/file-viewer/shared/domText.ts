/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { DOMAnchor } from "../core/types";

export interface DOMTextEntry {
  end: number;
  node: Text;
  start: number;
}

export interface DOMTextIndex {
  entries: readonly DOMTextEntry[];
  text: string;
}

const isVisibleTextNode = (node: Text) => {
  const parent = node.parentElement;
  return (
    parent !== null &&
    parent.closest("[aria-hidden='true'], [data-annotation-overlay]") === null
  );
};

export const buildDOMTextIndex = (root: HTMLElement): DOMTextIndex => {
  const entries: DOMTextEntry[] = [];
  const walker = root.ownerDocument.createTreeWalker(
    root,
    NodeFilter.SHOW_TEXT,
  );
  let text = "";
  let current = walker.nextNode();
  while (current) {
    const node = current as Text;
    if (isVisibleTextNode(node)) {
      const start = text.length;
      text += node.data;
      entries.push({ end: text.length, node, start });
    }
    current = walker.nextNode();
  }
  return { entries, text };
};

const findBoundary = (
  index: DOMTextIndex,
  offset: number,
  preferEnd: boolean,
) => {
  const clamped = Math.min(Math.max(offset, 0), index.text.length);
  const entry =
    index.entries.find(({ end, start }) =>
      preferEnd
        ? clamped > start && clamped <= end
        : clamped >= start && clamped < end,
    ) ?? index.entries.at(-1);
  if (!entry) return null;
  return {
    node: entry.node,
    offset: Math.min(Math.max(clamped - entry.start, 0), entry.node.length),
  };
};

export const createRangeFromOffsets = (
  root: HTMLElement,
  start: number,
  end: number,
) => {
  const index = buildDOMTextIndex(root);
  const startBoundary = findBoundary(index, start, false);
  const endBoundary = findBoundary(index, end, true);
  if (!startBoundary || !endBoundary || end <= start) return null;
  const range = root.ownerDocument.createRange();
  range.setStart(startBoundary.node, startBoundary.offset);
  range.setEnd(endBoundary.node, endBoundary.offset);
  return range;
};

export const createSourceRangeFromOffsets = (
  root: HTMLElement,
  start: number,
  end: number,
) => {
  const sourceRoots = Array.from(
    root.querySelectorAll<HTMLElement>("[data-source-start]"),
  );
  const find = (offset: number, preferEnd: boolean) => {
    for (const sourceRoot of sourceRoots) {
      const base = Number(sourceRoot.dataset.sourceStart);
      const length = sourceRoot.textContent?.length ?? 0;
      const matches = preferEnd
        ? offset > base && offset <= base + length
        : offset >= base && offset < base + length;
      if (!matches) continue;
      const localOffset = offset - base;
      const local = createRangeFromOffsets(
        sourceRoot,
        preferEnd ? Math.max(0, localOffset - 1) : localOffset,
        preferEnd ? localOffset : Math.min(length, localOffset + 1),
      );
      if (!local) continue;
      return {
        node: preferEnd ? local.endContainer : local.startContainer,
        offset: preferEnd ? local.endOffset : local.startOffset,
      };
    }
    return null;
  };
  const startBoundary = find(start, false);
  const endBoundary = find(end, true);
  if (!startBoundary || !endBoundary || end <= start) return null;
  const range = root.ownerDocument.createRange();
  range.setStart(startBoundary.node, startBoundary.offset);
  range.setEnd(endBoundary.node, endBoundary.offset);
  return range;
};

export const getRangeOffsets = (root: HTMLElement, range: Range) => {
  const index = buildDOMTextIndex(root);
  const locate = (container: Node, offset: number) => {
    if (container.nodeType === Node.TEXT_NODE) {
      const entry = index.entries.find(({ node }) => node === container);
      return entry ? entry.start + offset : null;
    }
    const boundary = root.ownerDocument.createRange();
    boundary.selectNodeContents(root);
    boundary.setEnd(container, offset);
    return boundary.toString().length;
  };
  const start = locate(range.startContainer, range.startOffset);
  const end = locate(range.endContainer, range.endOffset);
  return start === null || end === null ? null : { end, start };
};

export const getSourceRangeOffsets = (root: HTMLElement, range: Range) => {
  const locate = (container: Node, offset: number) => {
    const element =
      container.nodeType === Node.ELEMENT_NODE
        ? (container as Element)
        : container.parentElement;
    const sourceRoot = element?.closest<HTMLElement>("[data-source-start]");
    if (!sourceRoot || !root.contains(sourceRoot)) return null;
    const base = Number(sourceRoot.dataset.sourceStart);
    if (!Number.isFinite(base)) return null;
    const localRange = root.ownerDocument.createRange();
    localRange.selectNodeContents(sourceRoot);
    localRange.setEnd(container, offset);
    return base + localRange.toString().length;
  };
  const start = locate(range.startContainer, range.startOffset);
  const end = locate(range.endContainer, range.endOffset);
  return start === null || end === null ? null : { end, start };
};

export const getElementXPath = (root: HTMLElement, element: Element) => {
  if (element === root) return ".";
  const parts: string[] = [];
  let current: Element | null = element;
  while (current && current !== root) {
    const tag = current.tagName.toLowerCase();
    const siblings = current.parentElement
      ? Array.from(current.parentElement.children).filter(
          (item) => item.tagName === current?.tagName,
        )
      : [];
    parts.unshift(`${tag}[${Math.max(1, siblings.indexOf(current) + 1)}]`);
    current = current.parentElement;
  }
  return current === root ? `./${parts.join("/")}` : ".";
};

export const createDOMAnchor = (
  root: HTMLElement,
  range: Range,
): DOMAnchor | null => {
  const container =
    range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE
      ? (range.commonAncestorContainer as Element)
      : range.commonAncestorContainer.parentElement;
  if (!container || !root.contains(container)) return null;
  const offsets = getRangeOffsets(container as HTMLElement, range);
  if (!offsets) return null;
  const rootIndex = buildDOMTextIndex(root);
  const rootOffsets = getRangeOffsets(root, range);
  return {
    contextAfter: rootOffsets
      ? rootIndex.text.slice(rootOffsets.end, rootOffsets.end + 32)
      : undefined,
    contextBefore: rootOffsets
      ? rootIndex.text.slice(
          Math.max(0, rootOffsets.start - 32),
          rootOffsets.start,
        )
      : undefined,
    endOffset: offsets.end,
    startOffset: offsets.start,
    xpath: getElementXPath(root, container),
  };
};

export const resolveDOMAnchor = (root: HTMLElement, anchor: DOMAnchor) => {
  const generatedPath = anchor.xpath.match(/^\.\/(.+)$/)?.[1];
  if (anchor.xpath === ".") {
    return createRangeFromOffsets(root, anchor.startOffset, anchor.endOffset);
  }
  if (generatedPath) {
    let current: Element = root;
    let valid = true;
    for (const part of generatedPath.split("/")) {
      const match = part.match(/^([a-z0-9-]+)\[(\d+)\]$/i);
      if (!match) {
        valid = false;
        break;
      }
      const [, tagName, rawIndex] = match;
      const children = Array.from(current.children).filter(
        (child) => child.tagName.toLowerCase() === tagName?.toLowerCase(),
      );
      const next = children[Number(rawIndex) - 1];
      if (!next) {
        valid = false;
        break;
      }
      current = next;
    }
    if (
      valid &&
      current instanceof root.ownerDocument.defaultView!.HTMLElement
    ) {
      const range = createRangeFromOffsets(
        current as HTMLElement,
        anchor.startOffset,
        anchor.endOffset,
      );
      if (range) return range;
    }
  }

  try {
    const XPathResultCtor = root.ownerDocument.defaultView?.XPathResult;
    if (XPathResultCtor) {
      const result = root.ownerDocument.evaluate(
        anchor.xpath,
        root,
        null,
        XPathResultCtor.FIRST_ORDERED_NODE_TYPE,
        null,
      );
      const node = result.singleNodeValue;
      const HTMLElementCtor = root.ownerDocument.defaultView?.HTMLElement;
      if (HTMLElementCtor && node instanceof HTMLElementCtor) {
        const range = createRangeFromOffsets(
          node,
          anchor.startOffset,
          anchor.endOffset,
        );
        if (range) return range;
      }
    }
  } catch {
    // Context fallback below handles stale or malformed XPath values.
  }

  const index = buildDOMTextIndex(root);
  const length = Math.max(1, anchor.endOffset - anchor.startOffset);
  const beforeIndex = anchor.contextBefore
    ? index.text.indexOf(anchor.contextBefore)
    : -1;
  const start =
    beforeIndex >= 0
      ? beforeIndex + (anchor.contextBefore?.length ?? 0)
      : anchor.contextAfter
        ? Math.max(0, index.text.indexOf(anchor.contextAfter) - length)
        : -1;
  if (start < 0) return null;
  const afterIndex = anchor.contextAfter
    ? index.text.indexOf(anchor.contextAfter, start)
    : -1;
  const end = afterIndex >= start ? afterIndex : start + length;
  return createRangeFromOffsets(root, start, Math.max(start + 1, end));
};

export const getRangeRects = (range: Range) =>
  Array.from(range.getClientRects(), (rect) => DOMRectReadOnly.fromRect(rect));

export const getTextPosition = (text: string, offset: number) => {
  const before = text.slice(0, Math.min(Math.max(offset, 0), text.length));
  const lines = before.split("\n");
  return {
    column: (lines.at(-1)?.length ?? 0) + 1,
    line: lines.length,
    offset,
  };
};
