/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { CSSProperties, FC, useMemo } from "react";

import { UniqueIdentifier } from "@dnd-kit/core";
import {
  AnimateLayoutChanges,
  NewIndexGetter,
  useSortable,
} from "@dnd-kit/sortable";

import { Item, ItemProps } from "../Item";
import { SortableProps } from "./Sortable";

export interface SortableItemProps {
  animateLayoutChanges?: AnimateLayoutChanges;
  disabled?: boolean;
  getNewIndex?: NewIndexGetter;
  id: UniqueIdentifier;
  index: number;
  handle: boolean;
  useDragOverlay?: boolean;
  insertPosition?: ItemProps["insertPosition"];
  onRemove?: (id: UniqueIdentifier) => void;
  style: (values: any) => CSSProperties;
  renderItem?: ItemProps["renderItem"];
  wrapperStyle: SortableProps["wrapperStyle"];
}

const SortableItem: FC<SortableItemProps> = ({
  disabled,
  animateLayoutChanges,
  getNewIndex,
  handle,
  id,
  index,
  insertPosition,
  onRemove,
  style,
  renderItem,
  useDragOverlay,
  wrapperStyle,
}) => {
  const {
    active,
    attributes,
    isDragging,
    isSorting,
    listeners,
    overIndex,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
  } = useSortable({
    id,
    animateLayoutChanges,
    disabled,
    getNewIndex,
  });

  const wrappedListeners = useMemo(() => {
    if (!listeners) {
      return listeners;
    }

    const next = { ...listeners };

    if (listeners.onMouseDown) {
      const originalOnMouseDown = listeners.onMouseDown;
      next.onMouseDown = (e: any) => {
        if (e.target?.dataset?.dragIgnore) {
          e.preventDefault();
          return;
        }
        originalOnMouseDown(e);
      };
    }

    if (listeners.onTouchStart) {
      const originalOnTouchStart = listeners.onTouchStart;
      next.onTouchStart = (e: any) => {
        if (e.target?.dataset?.dragIgnore) {
          e.preventDefault();
          return;
        }
        originalOnTouchStart(e);
      };
    }

    return next;
  }, [listeners]);

  const effectiveTransform = useDragOverlay ? null : transform;
  const effectiveTransition = useDragOverlay ? null : transition;

  const effectiveWrapperStyle = {
    ...wrapperStyle?.({ index, isDragging, active, id }),
    // 拖拽排序时，被拖起卡片的原位置占位统一由外层 wrapper 控制半透明，
    // 与业务层（如 StackUpload）作用在内层卡片的 transform/opacity 分层解耦，
    // 业务无需再写 CSS 覆盖；需要定制透明度时覆盖 --dragging-opacity 变量即可。
    ...(useDragOverlay && isDragging
      ? { opacity: "var(--dragging-opacity, 0.4)" }
      : null),
  };

  return (
    <Item
      ref={setNodeRef}
      value={id}
      disabled={disabled}
      dragging={isDragging}
      sorting={isSorting}
      handle={handle}
      insertPosition={insertPosition}
      handleProps={
        handle
          ? {
              ref: setActivatorNodeRef,
            }
          : undefined
      }
      renderItem={renderItem}
      index={index}
      style={style({
        index,
        id,
        isDragging,
        isSorting,
        overIndex,
      })}
      onRemove={onRemove ? () => onRemove(id) : undefined}
      transform={effectiveTransform}
      transition={effectiveTransition}
      wrapperStyle={effectiveWrapperStyle}
      listeners={wrappedListeners}
      data-index={index}
      data-id={id}
      dragOverlay={!useDragOverlay && isDragging}
      {...attributes}
    />
  );
};

export default SortableItem;
