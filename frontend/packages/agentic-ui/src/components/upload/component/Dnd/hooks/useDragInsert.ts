/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { DragEvent as ReactDragEvent } from "react";
import { useCallback, useMemo, useRef, useState } from "react";

export type DragInsertPosition = "before" | "after" | "over" | null;

export type DragInsertHover<TId extends string> = {
  overId: TId | null;
  position: DragInsertPosition;
};

export type ExternalDropResult<TId extends string> = {
  files: File[];
  urls: string[];
  overId: TId | null;
  position: DragInsertPosition;
  insertIndex: number;
  dataTransfer: DataTransfer | null;
  clientX: number;
  clientY: number;
};

export type UseDragInsertOptions<TId extends string> = {
  ids: TId[];
  isExternalDrag?: (dt: DataTransfer | null) => boolean;
  itemDataAttr?: string;
  getDropTargetFromPoint?: (x: number, y: number) => Element | null;
  stopPropagation?: boolean;

  replaceWidth?: number;
  onReplaceOnDrop?: (overId: TId, dt: DataTransfer | null) => boolean;
};

const defaultIsExternalDrag = (dt: DataTransfer | null) => {
  const types = dt?.types;
  if (!types) {
    return false;
  }
  const list = Array.from(types);

  if (list.includes("application/x-aml-media-tag")) {
    return false;
  }

  return (
    list.includes("Files") ||
    list.includes("text/uri-list") ||
    list.includes("text/html") ||
    list.includes("text/plain")
  );
};

const defaultGetDropTargetFromPoint = (x: number, y: number) =>
  document.elementFromPoint(x, y);

const extractUrlsFromDataTransfer = (dt: DataTransfer | null) => {
  if (!dt) {
    return [] as string[];
  }

  const urls: string[] = [];

  const uriList = dt.getData("text/uri-list");
  if (uriList) {
    for (const line of uriList.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) {
        continue;
      }
      urls.push(trimmed);
    }
  }

  const text = dt.getData("text/plain");
  if (text) {
    const candidates = text.match(/https?:\/\/[^\s"'<>]+/g) ?? [];
    for (const u of candidates) {
      urls.push(u);
    }
  }

  return Array.from(new Set(urls));
};

const clamp = (n: number, min: number, max: number) =>
  Math.max(min, Math.min(max, n));

export const useDragInsert = <TId extends string = string>(
  options: UseDragInsertOptions<TId>,
) => {
  const {
    ids,
    isExternalDrag = defaultIsExternalDrag,
    itemDataAttr = "data-dnd-id",
    getDropTargetFromPoint = defaultGetDropTargetFromPoint,
    stopPropagation = true,
    replaceWidth = 5,
    onReplaceOnDrop = () => true,
  } = options;

  const [isInternalDragging, setIsInternalDragging] = useState(false);
  const [isExternalDragging, setIsExternalDragging] = useState(false);
  const [externalOverId, setExternalOverId] = useState<TId | null>(null);
  const [externalInsertPosition, setExternalInsertPosition] =
    useState<DragInsertPosition>(null);

  const hoverRef = useRef<DragInsertHover<TId>>({
    overId: null,
    position: null,
  });

  const resetExternal = useCallback(() => {
    hoverRef.current = { overId: null, position: null };
    setIsExternalDragging(false);
    setExternalOverId(null);
    setExternalInsertPosition(null);
  }, []);

  const setHover = useCallback((next: DragInsertHover<TId>) => {
    hoverRef.current = next;
    setExternalOverId(next.overId);
    setExternalInsertPosition(next.position);
  }, []);

  const getInsertIndex = useCallback(
    (overId: TId | null, position: DragInsertPosition) => {
      if (!overId) {
        return ids.length;
      }

      const overIndex = ids.indexOf(overId);
      if (overIndex < 0) {
        return ids.length;
      }

      if (position === "over") {
        return clamp(overIndex, 0, ids.length);
      }

      const next = position === "before" ? overIndex : overIndex + 1;
      return clamp(next, 0, ids.length);
    },
    [ids],
  );

  const getHoverFromContainer = useCallback(
    (
      containerEl: HTMLElement | null | undefined,
      clientX: number,
      allowOver: boolean,
    ) => {
      if (!containerEl) {
        return { overId: null, position: null } as DragInsertHover<TId>;
      }

      const els = Array.from(
        containerEl.querySelectorAll(`[${itemDataAttr}]`),
      ) as HTMLElement[];
      const items = els
        .map((el) => {
          const id = (el.getAttribute(itemDataAttr) ?? null) as TId | null;
          const rect = el.getBoundingClientRect();
          const centerX = rect.left + rect.width / 2;
          return id ? { id, rect, centerX } : null;
        })
        .filter(Boolean) as { id: TId; rect: DOMRect; centerX: number }[];

      if (!items.length) {
        return { overId: null, position: null } as DragInsertHover<TId>;
      }

      const sorted = items.sort((a, b) => a.rect.left - b.rect.left);

      if (allowOver) {
        let nearest = sorted[0];
        let minDist = Math.abs(clientX - nearest.centerX);
        for (let i = 1; i < sorted.length; i += 1) {
          const cand = sorted[i];
          const dist = Math.abs(clientX - cand.centerX);
          if (dist < minDist) {
            minDist = dist;
            nearest = cand;
          }
        }

        if (minDist <= replaceWidth) {
          return {
            overId: nearest.id,
            position: "over",
          } as DragInsertHover<TId>;
        }
      }

      const first = sorted[0];
      const last = sorted[sorted.length - 1];

      if (clientX < first.centerX) {
        return { overId: first.id, position: "before" } as DragInsertHover<TId>;
      }

      if (clientX > last.centerX) {
        return { overId: last.id, position: "after" } as DragInsertHover<TId>;
      }

      const next = sorted.find((i) => clientX <= i.centerX) ?? last;
      return { overId: next.id, position: "before" } as DragInsertHover<TId>;
    },
    [itemDataAttr, replaceWidth],
  );

  const getBeforeAfterHoverFromEvent = useCallback(
    (clientX: number, clientY: number, containerEl?: HTMLElement | null) => {
      const target = getDropTargetFromPoint(
        clientX,
        clientY,
      ) as HTMLElement | null;
      const itemEl = target?.closest?.(
        `[${itemDataAttr}]`,
      ) as HTMLElement | null;
      const id = (itemEl?.getAttribute?.(itemDataAttr) ?? null) as TId | null;
      const rect = itemEl?.getBoundingClientRect();

      if (!id || !rect) {
        return getHoverFromContainer(containerEl ?? null, clientX, false);
      }

      const centerX = rect.left + rect.width / 2;
      return {
        overId: id,
        position: clientX > centerX ? "after" : "before",
      } as DragInsertHover<TId>;
    },
    [getDropTargetFromPoint, getHoverFromContainer, itemDataAttr],
  );

  const getExternalHoverFromEvent = useCallback(
    (clientX: number, clientY: number, containerEl?: HTMLElement | null) => {
      const target = getDropTargetFromPoint(
        clientX,
        clientY,
      ) as HTMLElement | null;
      const itemEl = target?.closest?.(
        `[${itemDataAttr}]`,
      ) as HTMLElement | null;
      const id = (itemEl?.getAttribute?.(itemDataAttr) ?? null) as TId | null;
      const rect = itemEl?.getBoundingClientRect();

      if (!id || !rect) {
        return getHoverFromContainer(containerEl ?? null, clientX, true);
      }

      const centerX = rect.left + rect.width / 2;
      const dx = clientX - centerX;

      if (Math.abs(dx) <= replaceWidth) {
        return { overId: id, position: "over" } as DragInsertHover<TId>;
      }

      return {
        overId: id,
        position: dx > 0 ? "after" : "before",
      } as DragInsertHover<TId>;
    },
    [getDropTargetFromPoint, getHoverFromContainer, itemDataAttr, replaceWidth],
  );

  const getContainerProps = useCallback(
    (args?: {
      onExternalDrop?: (result: ExternalDropResult<TId>) => void;
    }) => ({
      onDragEnter: (e: ReactDragEvent<HTMLElement>) => {
        if (!isExternalDrag(e.dataTransfer)) {
          return;
        }
        e.preventDefault();
        if (stopPropagation) {
          e.stopPropagation();
        }
        setIsExternalDragging(true);
      },
      onDragOver: (e: ReactDragEvent<HTMLElement>) => {
        if (!isExternalDrag(e.dataTransfer)) {
          return;
        }
        e.preventDefault();
        if (stopPropagation) {
          e.stopPropagation();
        }

        setIsExternalDragging(true);

        const next = getExternalHoverFromEvent(
          e.clientX,
          e.clientY,
          e.currentTarget as HTMLElement,
        );
        if (
          next.overId !== hoverRef.current.overId ||
          next.position !== hoverRef.current.position
        ) {
          setHover(next);
        }
      },
      onDragLeave: (e: ReactDragEvent<HTMLElement>) => {
        const related = e.relatedTarget as HTMLElement | null;
        if (related && (e.currentTarget as HTMLElement).contains(related)) {
          return;
        }
        resetExternal();
      },
      onDrop: (e: ReactDragEvent<HTMLElement>) => {
        if (!isExternalDrag(e.dataTransfer)) {
          return;
        }
        e.preventDefault();
        if (stopPropagation) {
          e.stopPropagation();
        }

        const dt = e.dataTransfer;
        let droppedFiles = Array.from(dt?.files ?? []);
        const urls = extractUrlsFromDataTransfer(dt);

        if (
          urls.length &&
          droppedFiles.length &&
          droppedFiles.every((f) => f.size === 0)
        ) {
          droppedFiles = [];
        }

        const computed = getExternalHoverFromEvent(
          e.clientX,
          e.clientY,
          e.currentTarget as HTMLElement,
        );
        const meta = computed.overId ? computed : hoverRef.current;

        let { overId } = meta;
        let { position } = meta;

        if (position === "over" && overId) {
          const allowReplace = onReplaceOnDrop(overId, dt);
          if (!allowReplace) {
            const fallback = getBeforeAfterHoverFromEvent(
              e.clientX,
              e.clientY,
              e.currentTarget as HTMLElement,
            );
            overId = fallback.overId;
            position = fallback.position;
          }
        }

        const insertIndex = getInsertIndex(overId, position);

        resetExternal();

        args?.onExternalDrop?.({
          files: droppedFiles,
          urls,
          overId,
          position,
          insertIndex,
          dataTransfer: dt,
          clientX: e.clientX,
          clientY: e.clientY,
        });
      },
    }),
    [
      getBeforeAfterHoverFromEvent,
      getExternalHoverFromEvent,
      getInsertIndex,
      isExternalDrag,
      onReplaceOnDrop,
      resetExternal,
      setHover,
      stopPropagation,
    ],
  );

  const getItemAttributes = useCallback(
    (id: TId) => ({
      [itemDataAttr]: id,
    }),
    [itemDataAttr],
  );

  const isDragging = isInternalDragging || isExternalDragging;

  return useMemo(
    () => ({
      isDragging,
      isInternalDragging,
      setIsInternalDragging,
      isExternalDragging,
      externalOverId,
      externalInsertPosition,
      hoverRef,
      resetExternal,
      getContainerProps,
      getItemAttributes,
    }),
    [
      isDragging,
      isInternalDragging,
      isExternalDragging,
      externalOverId,
      externalInsertPosition,
      resetExternal,
      getContainerProps,
      getItemAttributes,
    ],
  );
};
