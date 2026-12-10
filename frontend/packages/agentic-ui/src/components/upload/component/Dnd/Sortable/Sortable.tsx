/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../../config-provider";
import React, { CSSProperties, FC, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import {
  Active,
  closestCenter,
  type Collision,
  CollisionDetection,
  DragOverlay,
  DndContext,
  DropAnimation,
  KeyboardSensor,
  KeyboardCoordinateGetter,
  Modifiers,
  MouseSensor,
  MeasuringConfiguration,
  PointerActivationConstraint,
  TouchSensor,
  UniqueIdentifier,
  useSensor,
  useSensors,
  defaultDropAnimationSideEffects,
} from "@dnd-kit/core";
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  SortingStrategy,
  rectSortingStrategy,
  AnimateLayoutChanges,
  NewIndexGetter,
} from "@dnd-kit/sortable";

import { Item } from "../Item";
import { List } from "../List";
import { Wrapper } from "../Wrapper";
import { createRange } from "../utils";
import SortableItem, { type SortableItemProps } from "./SortableItem";

export interface SortableProps {
  activationConstraint?: PointerActivationConstraint;
  animateLayoutChanges?: AnimateLayoutChanges;
  adjustScale?: boolean;
  collisionDetection?: CollisionDetection;
  coordinateGetter?: KeyboardCoordinateGetter;
  Container?: any; // To-do: Fix me
  dropAnimation?: DropAnimation | null;
  getNewIndex?: NewIndexGetter;
  handle?: boolean;
  itemCount?: number;
  items?: UniqueIdentifier[];
  onItemsChange?: (
    items: UniqueIdentifier[],
    meta?: {
      activeId: UniqueIdentifier;
      overId: UniqueIdentifier;
      insertPosition: SortableItemProps["insertPosition"];
    },
  ) => void;
  onDragStateChange?: (dragging: boolean) => void;
  canReplaceOnOver?: (
    activeId: UniqueIdentifier,
    overId: UniqueIdentifier,
  ) => boolean;
  measuring?: MeasuringConfiguration;
  modifiers?: Modifiers;
  renderItem?: SortableItemProps["renderItem"];
  removable?: boolean;
  reorderItems?: typeof arrayMove;
  strategy?: SortingStrategy;
  style?: React.CSSProperties;
  useDragOverlay?: boolean;
  getItemStyles?: (args: {
    id: UniqueIdentifier;
    index: number;
    isSorting: boolean;
    isDragOverlay: boolean;
    overIndex: number;
    isDragging: boolean;
  }) => CSSProperties;
  wrapperStyle?: (args: {
    active: Pick<Active, "id"> | null;
    index: number;
    isDragging: boolean;
    id: UniqueIdentifier;
  }) => CSSProperties;
  isDisabled?: (id: UniqueIdentifier) => boolean;
}

export const activeCenterWithin: CollisionDetection = (args) => {
  const { collisionRect, droppableContainers } = args;

  const activeCenterX = collisionRect.left + collisionRect.width / 2;
  const activeCenterY = collisionRect.top + collisionRect.height / 2;

  const collisions: Collision[] = [];

  for (const droppableContainer of droppableContainers) {
    const rect = droppableContainer.rect.current;
    if (!rect) {
      continue;
    }

    const withinX = activeCenterX >= rect.left && activeCenterX <= rect.right;
    const withinY = activeCenterY >= rect.top && activeCenterY <= rect.bottom;
    if (!withinX || !withinY) {
      continue;
    }

    const droppableCenterX = rect.left + rect.width / 2;
    const droppableCenterY = rect.top + rect.height / 2;
    const value =
      Math.abs(activeCenterX - droppableCenterX) +
      Math.abs(activeCenterY - droppableCenterY);

    collisions.push({
      id: droppableContainer.id,
      data: {
        droppableContainer,
        value,
      },
    });
  }

  if (!collisions.length) {
    return closestCenter(args);
  }

  return collisions.sort(
    (a, b) =>
      ((a.data?.value || 0) as number) - ((b.data?.value || 0) as number),
  );
};

const dropAnimationConfig: DropAnimation = {
  sideEffects: defaultDropAnimationSideEffects({
    styles: {
      active: {
        opacity: "0.5",
      },
    },
  }),
};

const Sortable: FC<SortableProps> = ({
  activationConstraint,
  animateLayoutChanges,
  adjustScale = false,
  Container = List,
  collisionDetection = closestCenter,
  coordinateGetter = sortableKeyboardCoordinates,
  dropAnimation = dropAnimationConfig,
  getItemStyles = () => ({}),
  getNewIndex,
  handle = false,
  itemCount = 0,
  items: controlledItems,
  onItemsChange,
  onDragStateChange,
  canReplaceOnOver,
  isDisabled = () => false,
  measuring,
  modifiers,
  removable,
  renderItem,
  reorderItems = arrayMove,
  strategy = rectSortingStrategy,
  style,
  useDragOverlay,
  wrapperStyle = () => ({}),
}) => {
  const agenticConfig = useConfig();
  const [items, setItems] = useState<UniqueIdentifier[]>(
    () =>
      controlledItems ??
      createRange<UniqueIdentifier>(itemCount, (index) => index),
  );
  const [activeId, setActiveId] = useState<UniqueIdentifier | null>(null);
  const [overId, setOverId] = useState<UniqueIdentifier | null>(null);
  const [insertPosition, setInsertPosition] = useState<
    "before" | "after" | "over" | null
  >(null);
  const sensors = useSensors(
    useSensor(MouseSensor, {
      activationConstraint,
    }),
    useSensor(TouchSensor, {
      activationConstraint,
    }),
    useSensor(KeyboardSensor, {
      // Disable smooth scrolling in Cypress automated tests
      scrollBehavior: "Cypress" in window ? "auto" : undefined,
      coordinateGetter,
    }),
  );
  const isFirstAnnouncement = useRef(true);
  const getIndex = (id: UniqueIdentifier) => items.indexOf(id);
  const activeIndex = activeId !== null ? getIndex(activeId) : -1;
  const handleRemove = removable
    ? (id: UniqueIdentifier) =>
        setItems((items) => items.filter((item) => item !== id))
    : undefined;

  useEffect(() => {
    if (activeId === null) {
      isFirstAnnouncement.current = true;
    }
  }, [activeId]);

  useEffect(() => {
    if (!controlledItems) {
      return;
    }
    setItems(controlledItems);
  }, [controlledItems]);

  const accessibility = useRef({
    announcements: {
      onDragStart: () => "",
      onDragOver: () => "",
      onDragEnd: () => "",
      onDragCancel: () => "",
    },
    screenReaderInstructions: {
      draggable: "",
    },
  }).current;

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={collisionDetection}
      accessibility={accessibility}
      onDragStart={({ active }) => {
        if (!active) {
          return;
        }

        setActiveId(active.id);
        onDragStateChange?.(true);
      }}
      onDragOver={({ active, over }) => {
        if (!over || active.id === over.id) {
          setOverId(null);
          setInsertPosition(null);
          return;
        }

        setOverId(over.id);
      }}
      onDragMove={({ active, over }) => {
        if (!over || active.id === over.id) {
          setInsertPosition(null);
          return;
        }

        const activeRect =
          active.rect.current.translated ?? active.rect.current.initial;
        const overRect = over.rect;

        const replaceWidth = 5;
        const activeCenterX = activeRect
          ? activeRect.left + activeRect.width / 2
          : 0;
        const overCenterX = overRect.left + overRect.width / 2;

        let position: SortableItemProps["insertPosition"] = null;
        if (activeCenterX < overCenterX - replaceWidth) {
          position = "before";
        } else if (activeCenterX > overCenterX + replaceWidth) {
          position = "after";
        } else if (canReplaceOnOver?.(active.id, over.id)) {
          position = "over";
        } else {
          position = activeCenterX > overCenterX ? "after" : "before";
        }

        setInsertPosition(position);
      }}
      onDragEnd={({ active, over }) => {
        const finalInsertPosition = insertPosition;

        setActiveId(null);
        setOverId(null);
        setInsertPosition(null);
        onDragStateChange?.(false);

        if (!over || active.id === over.id) {
          return;
        }

        setItems((prev) => {
          const oldIndex = prev.indexOf(active.id);
          const overIndex = prev.indexOf(over.id);

          if (oldIndex < 0 || overIndex < 0) {
            return prev;
          }

          if (finalInsertPosition === "over") {
            if (canReplaceOnOver && !canReplaceOnOver(active.id, over.id)) {
              return prev;
            }

            const next = prev.filter(
              (id) => id !== active.id && id !== over.id,
            );
            const insertIndex =
              oldIndex < overIndex ? overIndex - 1 : overIndex;
            next.splice(insertIndex, 0, active.id);
            onItemsChange?.(next, {
              activeId: active.id,
              overId: over.id,
              insertPosition: finalInsertPosition,
            });
            return next;
          }

          let newIndex = overIndex;

          if (finalInsertPosition === "before") {
            newIndex = oldIndex < overIndex ? overIndex - 1 : overIndex;
          } else if (finalInsertPosition === "after") {
            newIndex = oldIndex < overIndex ? overIndex : overIndex + 1;
          }

          newIndex = Math.max(0, Math.min(prev.length - 1, newIndex));

          if (oldIndex === newIndex) {
            return prev;
          }

          const next = reorderItems(prev, oldIndex, newIndex);
          onItemsChange?.(next, {
            activeId: active.id,
            overId: over.id,
            insertPosition: finalInsertPosition,
          });
          return next;
        });
      }}
      onDragCancel={() => {
        setActiveId(null);
        setOverId(null);
        setInsertPosition(null);
        onDragStateChange?.(false);
      }}
      measuring={measuring}
      modifiers={modifiers}
    >
      <Wrapper style={style} center>
        <SortableContext items={items} strategy={strategy}>
          <Container>
            {items.map((value, index) => (
              <SortableItem
                key={value}
                id={value}
                handle={handle}
                index={index}
                insertPosition={overId === value ? insertPosition : null}
                style={getItemStyles}
                wrapperStyle={wrapperStyle}
                disabled={isDisabled(value)}
                renderItem={renderItem}
                onRemove={handleRemove}
                animateLayoutChanges={animateLayoutChanges}
                useDragOverlay={useDragOverlay}
                getNewIndex={getNewIndex}
              />
            ))}
          </Container>
        </SortableContext>
      </Wrapper>
      {useDragOverlay
        ? createPortal(
            <DragOverlay
              adjustScale={adjustScale}
              dropAnimation={dropAnimation}
            >
              {activeId !== null ? (
                <Item
                  value={items[activeIndex]}
                  handle={handle}
                  index={activeIndex}
                  renderItem={renderItem}
                  wrapperStyle={wrapperStyle({
                    active: { id: activeId },
                    index: activeIndex,
                    isDragging: true,
                    id: items[activeIndex],
                  })}
                  style={getItemStyles({
                    id: items[activeIndex],
                    index: activeIndex,
                    isSorting: activeId !== null,
                    isDragging: true,
                    overIndex: -1,
                    isDragOverlay: true,
                  })}
                  dragOverlay
                />
              ) : null}
            </DragOverlay>,
            agenticConfig.getPopupContainer(),
          )
        : null}
    </DndContext>
  );
};

export default Sortable;
