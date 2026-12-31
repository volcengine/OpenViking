/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type {
  CreateTextSlotsFromMatchesOptions,
  InsertedElementItem,
  TextSlot,
  TextSlotMatchContext,
  TextSlotPlacement,
  TextSlotRenderContext,
  TextSlotRenderValue,
} from "./types";

const normalizeRange = (range: number | [number, number]): [number, number] =>
  Array.isArray(range) ? range : [range, range];

const cloneMatch = (match: RegExpExecArray): RegExpExecArray => {
  const cloned = [...match] as RegExpExecArray;

  cloned.index = match.index;
  cloned.input = match.input;
  cloned.groups = match.groups ? { ...match.groups } : undefined;

  return cloned;
};

const toGlobalMatcher = (matcher: RegExp) =>
  new RegExp(
    matcher.source,
    matcher.flags.includes("g") ? matcher.flags : `${matcher.flags}g`,
  );

const resolveRenderValue = (
  render: TextSlotRenderValue,
  context: TextSlotRenderContext,
) => (typeof render === "function" ? render(context) : render);

const getTargetRange = (slot: TextSlot): [number, number] =>
  "at" in slot ? [slot.at, slot.at] : normalizeRange(slot.range);

const getPlacement = (slot: TextSlot): TextSlotPlacement =>
  "at" in slot ? (slot.placement ?? "after") : (slot.placement ?? "replace");

const getInsertionRange = (slot: TextSlot) => {
  const [start, end] = getTargetRange(slot);
  const placement = getPlacement(slot);

  if (placement === "before") {
    return [start, start] as const;
  }

  if (placement === "after") {
    return [end, end] as const;
  }

  return [start, end] as const;
};

export const normalizeTextSlots = (
  source: string,
  textSlots: TextSlot[] = [],
): InsertedElementItem[] =>
  textSlots.map((slot, index) => {
    const [start, end] = getTargetRange(slot);
    const [insertStart, insertEnd] = getInsertionRange(slot);
    const placement = getPlacement(slot);
    const targetText = source.slice(start, end);

    return {
      range: [insertStart, insertEnd] as [number, number],
      type: slot.display,
      mode: slot.mode,
      render: (text) =>
        resolveRenderValue(slot.render, {
          text: text ?? targetText,
          targetText,
          start,
          end,
          placement,
          index,
          source,
        }),
    };
  });

export const createTextSlotsFromMatches = (
  source: string,
  matcher: RegExp,
  options: CreateTextSlotsFromMatchesOptions,
): TextSlot[] => {
  const slots: TextSlot[] = [];
  const regex = toGlobalMatcher(matcher);
  let match: RegExpExecArray | null;

  while ((match = regex.exec(source))) {
    const currentMatch = cloneMatch(match);
    const matchText = currentMatch[0] ?? "";
    const start = currentMatch.index;
    const end = start + matchText.length;
    const render = options.render;

    slots.push({
      range: [start, end] as [number, number],
      display: options.display,
      placement: options.placement,
      mode: options.mode,
      render: (context: TextSlotRenderContext) => {
        if (typeof render !== "function") {
          return render;
        }

        return render({
          ...context,
          match: currentMatch,
          matchText,
        } satisfies TextSlotMatchContext);
      },
    });

    if (!matchText) {
      regex.lastIndex += 1;
    }
  }

  return slots;
};
