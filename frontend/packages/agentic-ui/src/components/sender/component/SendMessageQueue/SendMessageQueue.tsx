/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import {
  AutoScrollActivator,
  closestCenter,
  DndContext,
  DragOverlay,
  KeyboardSensor,
  type Modifier,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import clsx from "clsx";
import { useRef } from "react";
import { createPortal } from "react-dom";

import { useT } from "../../../../i18n";
import { useConfig } from "../../../config-provider";
import { QueueItem } from "./QueueItem";
import type {
  SendMessageQueueItem,
  SendMessageQueueItemRenderContext,
  SendMessageQueueProps,
  SendMessageQueueRenderContext,
} from "./interface";

const restrictQueueDrag: Modifier = ({
  activeNodeRect,
  containerNodeRect,
  transform,
}) => {
  if (!activeNodeRect || !containerNodeRect) return transform;
  // 用原行的位置计算位移边界，让浮层与排序碰撞共用同一坐标。
  return {
    ...transform,
    x: 0,
    y: Math.max(
      containerNodeRect.top - activeNodeRect.top,
      Math.min(transform.y, containerNodeRect.bottom - activeNodeRect.bottom),
    ),
  };
};

const queueDragModifiers = [restrictQueueDrag];

function SortableQueueItem<T extends SendMessageQueueItem>({
  item,
  index,
  queue,
  props,
}: {
  item: T;
  index: number;
  queue: SendMessageQueueRenderContext<T>;
  props: SendMessageQueueProps<T>;
}) {
  const t = useT("sendMessageQueue");
  const { getPopupContainer } = useConfig();
  const isEditing = item.id === props.editingId;
  const disabled = Boolean(props.disabled || item.disabled || isEditing);
  const draggable = props.draggable !== false && Boolean(props.onReorder);
  const {
    attributes,
    listeners,
    isDragging,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
  } = useSortable({
    id: item.id,
    disabled: disabled || !draggable,
    attributes: { roleDescription: t("drag") },
  });
  const showOverlay = isDragging && !props.renderItem;

  const context: SendMessageQueueItemRenderContext<T> = {
    item,
    index,
    disabled,
    isEditing,
    isDragging,
    draggable,
    itemProps: {
      ref: setNodeRef,
      role: "listitem",
      style: {
        // 原行只占位，避免跟手位移扩大列表的滚动范围。
        transform: showOverlay ? undefined : CSS.Transform.toString(transform),
        transition,
      },
    },
    dragHandleProps: {
      ...attributes,
      ...listeners,
      ref: setActivatorNodeRef,
      type: "button",
      disabled: disabled || !draggable,
      "aria-label": `${t("drag")} ${index + 1}`,
    },
    onImmediatelySend: props.onImmediatelySend
      ? () => queue.immediatelySend(item.id)
      : undefined,
    onEdit: props.onEdit ? () => queue.edit(item.id) : undefined,
    onDelete: props.onDelete ? () => queue.delete(item.id) : undefined,
  };

  if (props.renderItem) return props.renderItem(context);

  return (
    <>
      <QueueItem context={context} />
      {showOverlay &&
        createPortal(
          <DragOverlay dropAnimation={null} style={{ pointerEvents: "none" }}>
            <QueueItem context={context} overlay />
          </DragOverlay>,
          getPopupContainer(),
        )}
    </>
  );
}

export function SendMessageQueue<T extends SendMessageQueueItem>(
  props: SendMessageQueueProps<T>,
) {
  const { items, editingId, disabled = false, className, style } = props;
  const { getPrefixCls } = useConfig();
  const prefixCls = getPrefixCls("send-message-queue");
  const queueRef = useRef<HTMLDivElement>(null);
  const useDefaultLayout = !props.render && !props.renderItem;
  const t = useT("sendMessageQueue");
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );

  function act(
    id: string,
    callback: SendMessageQueueProps<T>["onImmediatelySend"],
  ) {
    const index = items.findIndex((item) => item.id === id);
    const item = items[index];
    if (!item || disabled || item.disabled || id === editingId) return;
    callback?.(item, index);
  }

  const context: SendMessageQueueRenderContext<T> = {
    items,
    itemsNode: null,
    disabled,
    editingId,
    immediatelySend: (id) => act(id, props.onImmediatelySend),
    edit: (id) => act(id, props.onEdit),
    delete: (id) => act(id, props.onDelete),
    move(id, toIndex) {
      const fromIndex = items.findIndex((item) => item.id === id);
      const item = items[fromIndex];
      if (
        disabled ||
        !item ||
        item.disabled ||
        id === editingId ||
        !Number.isInteger(toIndex) ||
        toIndex < 0 ||
        toIndex >= items.length ||
        fromIndex === toIndex
      ) {
        return;
      }
      props.onReorder?.(arrayMove([...items], fromIndex, toIndex));
    },
  };
  context.itemsNode = items.map((item, index) => (
    <SortableQueueItem
      key={item.id}
      item={item}
      index={index}
      queue={context}
      props={props}
    />
  ));

  if (!items.length && !props.render) return null;

  return (
    <DndContext
      sensors={sensors}
      modifiers={useDefaultLayout ? queueDragModifiers : undefined}
      autoScroll={
        useDefaultLayout
          ? {
              activator: AutoScrollActivator.DraggableRect,
              canScroll: (element) => element === queueRef.current,
            }
          : undefined
      }
      collisionDetection={closestCenter}
      accessibility={{
        screenReaderInstructions: { draggable: t("dragInstructions") },
        announcements: {
          onDragStart: () => t("dragAnnouncements.start"),
          onDragOver: ({ over }) =>
            over
              ? t("dragAnnouncements.over", {
                  position: items.findIndex((item) => item.id === over.id) + 1,
                  count: items.length,
                })
              : undefined,
          onDragEnd: ({ over }) =>
            t(over ? "dragAnnouncements.end" : "dragAnnouncements.cancel"),
          onDragCancel: () => t("dragAnnouncements.cancel"),
        },
      }}
      onDragEnd={({ active, over }) => {
        if (over && props.draggable !== false) {
          context.move(
            String(active.id),
            items.findIndex((item) => item.id === over.id),
          );
        }
      }}
    >
      <SortableContext
        items={items.map((item) => item.id)}
        strategy={verticalListSortingStrategy}
      >
        {props.render ? (
          props.render(context)
        ) : (
          <div
            ref={queueRef}
            className={clsx(prefixCls, className)}
            style={style}
            role="list"
            aria-label={t("queue")}
            aria-disabled={disabled || undefined}
          >
            {context.itemsNode}
          </div>
        )}
      </SortableContext>
    </DndContext>
  );
}

export default SendMessageQueue;
