/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import {
  useCallback,
  useMemo,
  useEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import type { FileViewerSelection } from "../../core/types";
import { getRangeRects } from "../../shared/domText";
import { resolveDiffAnchor } from "./anchors";
import {
  entryLines,
  type DiffEntry,
  type DiffLine,
  type PreparedDiffDocument,
} from "./model";
import type {
  DiffAnchor,
  DiffSelectionPayload,
  DiffTextRange,
  DiffViewMode,
} from "./types";

interface Options {
  document: PreparedDiffDocument;
  entry?: DiffEntry;
  viewMode: DiffViewMode;
  contentVersion?: string;
  rootRef: RefObject<HTMLElement | null>;
  emitSelection?: (selection: FileViewerSelection | null) => void;
}

const endpoint = (node: Node, offset: number, root: HTMLElement) => {
  const element =
    node.nodeType === Node.ELEMENT_NODE
      ? (node as Element)
      : node.parentElement;
  const cell = element?.closest<HTMLElement>("[data-diff-text]");
  if (!cell || !root.contains(cell)) return null;
  try {
    const range = cell.ownerDocument.createRange();
    range.selectNodeContents(cell);
    range.setEnd(node, offset);
    return { cell, column: range.toString().length };
  } catch {
    return null;
  }
};

export const readDiffTextSelection = (
  model: PreparedDiffDocument,
  entry: DiffEntry | undefined,
  root: HTMLElement,
  range: Range,
): DiffAnchor | null => {
  const start = endpoint(range.startContainer, range.startOffset, root);
  const end = endpoint(range.endContainer, range.endOffset, root);
  if (!start || !end) return null;
  const sourceBlock = start.cell.closest("[data-diff-source-root]");
  if (sourceBlock) {
    if (sourceBlock !== end.cell.closest("[data-diff-source-root]"))
      return null;
    return {
      kind: "source",
      revision: model.revision,
      start: Number(start.cell.dataset.sourceStart) + start.column,
      end: Number(end.cell.dataset.sourceStart) + end.column,
    };
  }
  if (!entry || end.cell.closest("[data-diff-source-root]")) return null;
  const firstId = start.cell.dataset.lineId;
  const lastId = end.cell.dataset.lineId;
  const lines = entryLines(entry);
  const startSide = start.cell.dataset.diffSide;
  const endSide = end.cell.dataset.diffSide;
  if (
    (startSide === "old" || startSide === "new") &&
    (endSide === "old" || endSide === "new") &&
    startSide !== endSide
  ) {
    const byId = new Map(lines.map((line) => [line.id, line]));
    const ranges: DiffTextRange[] = [];
    for (const side of ["old", "new"] as const) {
      const cells = Array.from(
        root.querySelectorAll<HTMLElement>(
          `[data-diff-text][data-line-id][data-diff-side="${side}"]`,
        ),
      ).filter((cell) => range.intersectsNode(cell));
      if (!cells.length) continue;
      const numbers = cells.map((cell) => {
        const line = byId.get(cell.dataset.lineId ?? "");
        return side === "old" ? line?.oldLine : line?.newLine;
      });
      const firstLine = numbers[0];
      const lastLine = numbers.at(-1);
      if (
        firstLine === undefined ||
        lastLine === undefined ||
        !numbers.every((number, index) => number === firstLine + index)
      )
        return null;
      const firstCell = cells[0];
      const lastCell = cells.at(-1)!;
      const from = {
        line: firstLine,
        column: firstCell === start.cell ? start.column : 0,
      };
      const to = {
        line: lastLine,
        column:
          lastCell === end.cell
            ? end.column
            : (lastCell.textContent?.length ?? 0),
      };
      if (from.line < to.line || from.column < to.column)
        ranges.push({ side, start: from, end: to });
    }
    const ref = {
      revision: model.revision,
      partIndex: entry.partIndex,
      entryIndex: entry.entryIndex,
    };
    if (ranges.length === 2)
      return { ...ref, kind: "ranges", ranges: [ranges[0], ranges[1]] };
    if (ranges.length === 1) return { ...ref, kind: "text", ...ranges[0] };
    return null;
  }
  const first = lines.findIndex((line) => line.id === firstId);
  const last = lines.findIndex((line) => line.id === lastId);
  if (first < 0 || last < first) return null;
  let side: "old" | "new";
  if (startSide !== "both" && endSide !== "both") {
    if (startSide !== endSide || (startSide !== "old" && startSide !== "new"))
      return null;
    side = startSide;
  } else {
    const selected = lines.slice(first, last + 1);
    if (selected.every((line) => line.newLine !== undefined)) side = "new";
    else if (selected.every((line) => line.oldLine !== undefined)) side = "old";
    else
      return {
        kind: "patch",
        revision: model.revision,
        partIndex: entry.partIndex,
        entryIndex: entry.entryIndex,
        start: lines[first].patchSpan.start + start.column,
        end: lines[last].patchSpan.start + end.column,
      };
  }
  const from = side === "old" ? lines[first].oldLine : lines[first].newLine;
  const to = side === "old" ? lines[last].oldLine : lines[last].newLine;
  if (from === undefined || to === undefined) return null;
  return {
    kind: "text",
    revision: model.revision,
    partIndex: entry.partIndex,
    entryIndex: entry.entryIndex,
    side,
    start: { line: from, column: start.column },
    end: { line: to, column: end.column },
  };
};

export const useDiffSelection = (options: Options) => {
  const latest = useRef(options);
  latest.current = options;
  const selected = useRef<DiffSelectionPayload | null>(null);
  const origin = useRef<{
    entryId: string;
    side: "old" | "new";
    line: number;
  } | null>(null);
  const dragging = useRef<"old" | "new" | null>(null);
  const [lineSelection, setLineSelection] = useState<Extract<
    DiffAnchor,
    { kind: "lines" }
  > | null>(null);

  const emit = useCallback(
    (anchor: DiffAnchor | null, rects: readonly DOMRectReadOnly[] = []) => {
      const current = latest.current;
      const resolved = anchor
        ? resolveDiffAnchor(current.document, anchor)
        : null;
      const payload: DiffSelectionPayload | null = resolved
        ? {
            type: "diff",
            anchor: resolved.anchor,
            text: resolved.text,
            ...(resolved.kind === "code" && resolved.segments
              ? { segments: resolved.segments }
              : {}),
          }
        : null;
      selected.current = payload;
      current.emitSelection?.(
        payload
          ? {
              fileType: "diff",
              viewMode: current.viewMode,
              payload,
              anchor: { rects },
            }
          : null,
      );
      return payload;
    },
    [],
  );

  const selectLine = useCallback(
    (line: DiffLine, side: "old" | "new", extend = false) => {
      const current = latest.current;
      const entry = current.entry;
      const number = side === "old" ? line.oldLine : line.newLine;
      if (!entry || number === undefined) return;
      if (
        !extend ||
        origin.current?.entryId !== entry.id ||
        origin.current.side !== side
      )
        origin.current = { entryId: entry.id, side, line: number };
      const anchor: Extract<DiffAnchor, { kind: "lines" }> = {
        kind: "lines",
        revision: current.document.revision,
        partIndex: entry.partIndex,
        entryIndex: entry.entryIndex,
        side,
        startLine: Math.min(origin.current.line, number),
        endLine: Math.max(origin.current.line, number),
      };
      const root = current.rootRef.current;
      const rects: DOMRectReadOnly[] = [];
      for (const cell of Array.from(
        root?.querySelectorAll<HTMLElement>("[data-diff-text][data-line-id]") ??
          [],
      )) {
        const lineNumber = Number(
          side === "old" ? cell.dataset.oldLine : cell.dataset.newLine,
        );
        if (
          (cell.dataset.diffSide === side ||
            cell.dataset.diffSide === "both") &&
          lineNumber >= anchor.startLine &&
          lineNumber <= anchor.endLine
        )
          rects.push(cell.getBoundingClientRect());
      }
      setLineSelection(emit(anchor, rects) ? anchor : null);
      root?.ownerDocument.getSelection()?.removeAllRanges();
    },
    [emit],
  );

  // 视图或挂载内容变化时清理选区；宿主回调变化通过 latest 读取。
  const lifecycle = useMemo(
    () => ({
      document: options.document,
      entryId: options.entry?.id,
      viewMode: options.viewMode,
      contentVersion: options.contentVersion,
      rootRef: options.rootRef,
    }),
    [
      options.document,
      options.entry?.id,
      options.viewMode,
      options.contentVersion,
      options.rootRef,
    ],
  );
  useEffect(() => {
    const root = lifecycle.rootRef.current;
    if (!root) return;
    const owner = root.ownerDocument;
    setLineSelection(null);
    origin.current = null;
    selected.current = null;
    const previous = owner.getSelection();
    if (
      previous?.rangeCount &&
      root.contains(previous.getRangeAt(0).commonAncestorContainer)
    )
      previous.removeAllRanges();
    const onSelection = () => {
      const selection = owner.getSelection();
      if (!selection || selection.isCollapsed || !selection.rangeCount) {
        if (selected.current?.anchor.kind !== "lines") emit(null);
        return;
      }
      const range = selection.getRangeAt(0);
      if (!root.contains(range.commonAncestorContainer)) {
        if (selected.current) {
          setLineSelection(null);
          emit(null);
        }
        return;
      }
      origin.current = null;
      setLineSelection(null);
      const current = latest.current;
      emit(
        readDiffTextSelection(current.document, current.entry, root, range),
        getRangeRects(range),
      );
    };
    const onCopy = (event: ClipboardEvent) => {
      if (!selected.current || !event.clipboardData) return;
      const selection = owner.getSelection();
      const containsSelection =
        selection?.rangeCount &&
        root.contains(selection.getRangeAt(0).commonAncestorContainer);
      if (!containsSelection && !root.contains(owner.activeElement)) return;
      event.clipboardData.setData("text/plain", selected.current.text);
      event.preventDefault();
    };
    const onPointerDown = (event: PointerEvent) => {
      if (
        event.target instanceof Element &&
        root.contains(event.target) &&
        event.target.closest("[data-diff-line-number]")
      )
        return;
      if (selected.current) emit(null);
      dragging.current = null;
      origin.current = null;
      setLineSelection(null);
    };
    const onPointerUp = () => {
      dragging.current = null;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && selected.current) {
        setLineSelection(null);
        origin.current = null;
        emit(null);
      }
    };
    owner.addEventListener("selectionchange", onSelection);
    owner.addEventListener("copy", onCopy);
    owner.addEventListener("pointerdown", onPointerDown);
    owner.addEventListener("pointerup", onPointerUp);
    owner.addEventListener("keydown", onKeyDown);
    return () => {
      owner.removeEventListener("selectionchange", onSelection);
      owner.removeEventListener("copy", onCopy);
      owner.removeEventListener("pointerdown", onPointerDown);
      owner.removeEventListener("pointerup", onPointerUp);
      owner.removeEventListener("keydown", onKeyDown);
      dragging.current = null;
      selected.current = null;
      latest.current.emitSelection?.(null);
    };
  }, [lifecycle, emit]);

  const clear = useCallback(() => {
    setLineSelection(null);
    origin.current = null;
    emit(null);
    const root = latest.current.rootRef.current;
    const native = root?.ownerDocument.getSelection();
    if (
      native?.rangeCount &&
      root?.contains(native.getRangeAt(0).commonAncestorContainer)
    )
      native.removeAllRanges();
  }, [emit]);
  return useMemo(
    () => ({ lineSelection, selectLine, dragging, clear }),
    [lineSelection, selectLine, clear],
  );
};
