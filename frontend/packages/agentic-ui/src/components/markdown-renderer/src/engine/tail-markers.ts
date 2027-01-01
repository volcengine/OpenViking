/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { Element, ElementContent, Root } from "hast";

import { INSERTED_SLOT_TAG } from "./insertions";

export const TAIL_MARKER_TAG = "agentic-markdown-tail-marker";

type TailMarkerKind = "ellipsis" | "indicator";

type TailMarkerOptions = {
  showEllipsis?: boolean;
  showIndicator?: boolean;
};

type TailInsertStatus = "inserted" | "blocked" | "none";

type TailInsertResult = {
  children: ElementContent[];
  status: TailInsertStatus;
};

const BLOCKED_TAIL_TAGS = new Set(["img", "pre"]);

const INLINE_SELF_INSERT_TAGS = new Set([
  "span",
  "a",
  "em",
  "strong",
  "u",
  "del",
  "mark",
  "small",
  "sub",
  "sup",
]);

const INLINE_SELF_FIRST_TAGS = new Set([
  INSERTED_SLOT_TAG,
  "data-inline",
  "code",
]);

const cloneElement = (
  element: Element,
  children: ElementContent[],
): Element => ({
  ...element,
  properties: element.properties ? { ...element.properties } : {},
  children,
});

const createMarker = (kind: TailMarkerKind): Element => ({
  type: "element",
  tagName: TAIL_MARKER_TAG,
  properties: {
    dataKind: kind,
  },
  children: [],
});

const createMarkers = ({
  showEllipsis,
  showIndicator,
}: TailMarkerOptions): ElementContent[] => {
  const markers: ElementContent[] = [];

  if (showEllipsis) {
    markers.push(createMarker("ellipsis"));
  }

  if (showIndicator) {
    markers.push(createMarker("indicator"));
  }

  return markers;
};

const replaceChild = (
  children: ElementContent[],
  index: number,
  nextChild: ElementContent,
) => [...children.slice(0, index), nextChild, ...children.slice(index + 1)];

const insertAfter = (
  children: ElementContent[],
  index: number,
  markers: ElementContent[],
): ElementContent[] => [
  ...children.slice(0, index + 1),
  ...markers,
  ...children.slice(index + 1),
];

const insertMarkersIntoChildren = (
  children: ElementContent[],
  markers: ElementContent[],
): TailInsertResult => {
  for (let index = children.length - 1; index >= 0; index -= 1) {
    const child = children[index];

    if (child.type === "text") {
      if (!child.value.trim()) {
        continue;
      }

      return {
        children: insertAfter(children, index, markers),
        status: "inserted",
      };
    }

    if (child.type !== "element") {
      continue;
    }

    if (BLOCKED_TAIL_TAGS.has(child.tagName)) {
      return {
        children,
        status: "blocked",
      };
    }

    if (INLINE_SELF_FIRST_TAGS.has(child.tagName)) {
      return {
        children: insertAfter(children, index, markers),
        status: "inserted",
      };
    }

    if (child.children.length > 0) {
      const nested = insertMarkersIntoChildren(child.children, markers);

      if (nested.status !== "none") {
        return {
          children:
            nested.status === "inserted"
              ? replaceChild(
                  children,
                  index,
                  cloneElement(child, nested.children),
                )
              : children,
          status: nested.status,
        };
      }
    }

    if (INLINE_SELF_INSERT_TAGS.has(child.tagName)) {
      return {
        children: insertAfter(children, index, markers),
        status: "inserted",
      };
    }
  }

  return {
    children,
    status: "none",
  };
};

export const applyTailMarkers = (
  root: Root | undefined,
  options: TailMarkerOptions,
) => {
  if (!root || (!options.showEllipsis && !options.showIndicator)) {
    return root;
  }

  const markers = createMarkers(options);
  if (!markers.length) {
    return root;
  }

  const result = insertMarkersIntoChildren(
    root.children as ElementContent[],
    markers,
  );
  if (result.status !== "inserted") {
    return root;
  }

  return {
    ...root,
    children: result.children,
  } satisfies Root;
};
