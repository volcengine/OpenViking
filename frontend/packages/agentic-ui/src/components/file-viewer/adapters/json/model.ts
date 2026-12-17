/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import {
  type Node as JsonNode,
  type ParseError,
  parseTree,
} from "jsonc-parser";

export const MAX_FLAT_NODES = 100_000;
const STOP = Symbol("stop-json-flatten");

export type JsonNodeKind =
  | "object"
  | "array"
  | "string"
  | "number"
  | "boolean"
  | "null"
  | "error";

export interface FlatNode {
  childCount: number;
  childEnd: number;
  childStart: number;
  depth: number;
  hasComma: boolean;
  id: number;
  key: string | number | null;
  keyPreview: string | null;
  kind: JsonNodeKind;
  line: number;
  parent: number;
  role: "open" | "scalar" | "close";
  valueLength: number;
  valueOffset: number;
  valuePreview: string | null;
}

export interface ParsedJsonRecord {
  errors: ParseError[];
  nodes: FlatNode[];
  valid: boolean;
}

const getLineStarts = (text: string) => {
  const starts = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "\n") starts.push(index + 1);
  }
  return starts;
};

const getLine = (starts: readonly number[], offset: number) => {
  let low = 0;
  let high = starts.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (starts[middle] <= offset) low = middle + 1;
    else high = middle;
  }
  return Math.max(1, low);
};

const getKind = (node: JsonNode): JsonNodeKind => {
  if (node.type === "object" || node.type === "array") return node.type;
  if (
    node.type === "string" ||
    node.type === "number" ||
    node.type === "boolean" ||
    node.type === "null"
  ) {
    return node.type;
  }
  return "error";
};

export const parseJsonRecord = (
  text: string,
  lineOffset = 0,
): ParsedJsonRecord => {
  const errors: ParseError[] = [];
  const root = parseTree(text, errors, {
    allowEmptyContent: true,
    allowTrailingComma: false,
    disallowComments: true,
  });
  if (!root) return { errors, nodes: [], valid: text.trim().length === 0 };

  const starts = getLineStarts(text);
  const nodes: FlatNode[] = [];

  const append = (node: FlatNode) => {
    if (nodes.length >= MAX_FLAT_NODES - 1) {
      nodes.push({
        childCount: 0,
        childEnd: -1,
        childStart: -1,
        depth: node.depth,
        hasComma: false,
        id: nodes.length,
        key: null,
        keyPreview: null,
        kind: "error",
        line: node.line,
        parent: node.parent,
        role: "scalar",
        valueLength: 0,
        valueOffset: node.valueOffset,
        valuePreview: "Structure limit reached. Use Source for full content.",
      });
      throw STOP;
    }
    nodes.push(node);
    return node.id;
  };

  const visit = (
    node: JsonNode,
    parent: number,
    depth: number,
    key: string | number | null,
    keyPreview: string | null,
    hasComma: boolean,
  ) => {
    const kind = getKind(node);
    const line = getLine(starts, node.offset) + lineOffset;
    if (kind !== "object" && kind !== "array") {
      append({
        childCount: 0,
        childEnd: -1,
        childStart: -1,
        depth,
        hasComma,
        id: nodes.length,
        key,
        keyPreview,
        kind,
        line,
        parent,
        role: "scalar",
        valueLength: node.length,
        valueOffset: node.offset,
        valuePreview: text.slice(node.offset, node.offset + node.length),
      });
      return;
    }

    const children = node.children ?? [];
    const openId = nodes.length;
    const open: FlatNode = {
      childCount: children.length,
      childEnd: -1,
      childStart: openId + 1,
      depth,
      hasComma: false,
      id: openId,
      key,
      keyPreview,
      kind,
      line,
      parent,
      role: "open",
      valueLength: node.length,
      valueOffset: node.offset,
      valuePreview: null,
    };
    append(open);

    children.forEach((child, index) => {
      const childHasComma = index < children.length - 1;
      if (kind === "object" && child.type === "property") {
        const key = child.children?.[0];
        const value = child.children?.[1];
        if (key && value) {
          const propertyKey = String(key.value ?? "");
          visit(
            value,
            openId,
            depth + 1,
            propertyKey,
            text.slice(key.offset, key.offset + key.length),
            childHasComma,
          );
        }
        return;
      }
      visit(child, openId, depth + 1, index, null, childHasComma);
    });

    const closeOffset = Math.max(node.offset, node.offset + node.length - 1);
    append({
      childCount: 0,
      childEnd: -1,
      childStart: -1,
      depth,
      hasComma,
      id: nodes.length,
      key,
      keyPreview: null,
      kind,
      line: getLine(starts, closeOffset) + lineOffset,
      parent: openId,
      role: "close",
      valueLength: node.length,
      valueOffset: node.offset,
      valuePreview: null,
    });
    open.childEnd = nodes.length;
  };

  try {
    visit(root, -1, 0, null, null, false);
  } catch (cause) {
    if (cause !== STOP) throw cause;
  }

  return { errors, nodes, valid: errors.length === 0 };
};

export const getJsonNodePathSegments = (
  nodes: readonly FlatNode[],
  node: FlatNode,
): readonly (string | number)[] => {
  const segments: (string | number)[] = [];
  let current: FlatNode | undefined = node;
  while (current && current.parent >= 0) {
    if (current.key !== null) segments.push(current.key);
    current = nodes[current.parent];
  }
  return segments.reverse();
};

export const buildVisibleNodes = (
  nodes: readonly FlatNode[],
  collapsed: ReadonlySet<number>,
  expanded: ReadonlySet<number>,
  defaultExpandDepth: number,
) => {
  const visible: number[] = [];
  let index = 0;
  while (index < nodes.length) {
    const node = nodes[index];
    visible.push(node.id);
    const defaultsToCollapsed =
      node.role === "open" && node.depth >= defaultExpandDepth;
    const isCollapsed =
      node.role === "open" &&
      (collapsed.has(node.id) ||
        (defaultsToCollapsed && !expanded.has(node.id)));
    if (isCollapsed && node.childEnd > index) {
      index = node.childEnd;
    } else {
      index += 1;
    }
  }
  return visible;
};
