/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { Element } from "hast";

import type { InsertedElementItem, InsertedElementItemType } from "../types";

import { decodeBase64, encodeBase64, replaceBetween } from "./utils";

export const INSERTED_SLOT_TAG = "agentic-markdown-slot";

const WRAPPERS: Record<InsertedElementItemType, string> = {
  inline: "",
  newline: "\n",
  block: "\n\n",
};

type Operation = {
  start: number;
  end: number;
  replacement: string;
  order: number;
};

const normalizeRange = (range: InsertedElementItem["range"]) =>
  Array.isArray(range) ? range : [range, range];

const toMarker = (index: number, text: string) =>
  `<${INSERTED_SLOT_TAG} data-slot-index="${index}" data-slot-text="${encodeBase64(
    text,
  )}"></${INSERTED_SLOT_TAG}>`;

const getReplacement = (
  source: string,
  item: InsertedElementItem,
  index: number,
) => {
  const [start, end] = normalizeRange(item.range);
  const text = source.slice(start, end);
  const wrapper = WRAPPERS[item.type ?? "inline"];

  if (item.mode === "raw") {
    const raw = item.render(text);
    return typeof raw === "string" ? `${wrapper}${raw}${wrapper}` : null;
  }

  return `${wrapper}${toMarker(index, text)}${wrapper}`;
};

const buildOperations = (
  source: string,
  insertedElements: InsertedElementItem[],
) => {
  const operations: Operation[] = [];

  insertedElements.forEach((item, index) => {
    const [start, end] = normalizeRange(item.range);
    if (start < 0 || end < start || start > source.length) {
      return;
    }

    const replacement = getReplacement(source, item, index);
    if (!replacement) {
      return;
    }

    operations.push({ start, end, replacement, order: index });
  });

  return operations.sort((left, right) =>
    left.start === right.start
      ? left.order - right.order
      : left.start - right.start,
  );
};

export const applyInsertedElements = (
  source: string,
  insertedElements: InsertedElementItem[] = [],
) => {
  let offset = 0;
  let current = source;

  for (const operation of buildOperations(source, insertedElements)) {
    const start = operation.start + offset;
    const end = operation.end + offset;
    current = replaceBetween(current, start, end, operation.replacement);
    offset += operation.replacement.length - (operation.end - operation.start);
  }

  return current;
};

export const readInsertedElement = (node: Element) => {
  if (node.tagName !== INSERTED_SLOT_TAG) {
    return null;
  }

  const properties = Object.fromEntries(
    Object.entries(node.properties ?? {}).map(([key, value]) => [
      key.toLowerCase(),
      value,
    ]),
  );

  const slotIndex = Number(
    properties.dataslotindex ?? properties["data-slot-index"],
  );
  const hasEncoded =
    "dataslottext" in properties || "data-slot-text" in properties;
  const encoded = String(
    properties.dataslottext ?? properties["data-slot-text"] ?? "",
  );

  if (Number.isNaN(slotIndex) || !hasEncoded) {
    return null;
  }

  return {
    index: slotIndex,
    text: decodeBase64(encoded),
  };
};
