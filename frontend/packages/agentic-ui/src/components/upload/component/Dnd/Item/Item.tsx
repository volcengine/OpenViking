/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../../config-provider";
import {
  CSSProperties,
  forwardRef,
  memo,
  ReactElement,
  Ref,
  useEffect,
} from "react";

import type { DraggableSyntheticListeners } from "@dnd-kit/core";
import type { Transform } from "@dnd-kit/utilities";
import classNames from "clsx";

export type Position = "before" | "after" | "over" | null;

export interface ItemProps {
  dragOverlay?: boolean;
  color?: string;
  disabled?: boolean;
  dragging?: boolean;
  handle?: boolean;
  handleProps?: any;
  height?: number;
  index?: number;
  fadeIn?: boolean;
  transform?: Transform | null;
  listeners?: DraggableSyntheticListeners;
  sorting?: boolean;
  insertPosition?: Position;
  style?: React.CSSProperties;
  transition?: string | null;
  wrapperStyle?: React.CSSProperties;
  value: React.ReactNode;
  onRemove?: () => void;
  renderItem?: (args: {
    dragOverlay: boolean;
    dragging: boolean;
    sorting: boolean;
    index: number | undefined;
    fadeIn: boolean;
    listeners: DraggableSyntheticListeners;
    ref: Ref<HTMLLIElement>;
    style?: CSSProperties;
    wrapperStyle?: CSSProperties;
    disabled?: boolean;
    color?: string;
    transform: ItemProps["transform"];
    transition: ItemProps["transition"];
    insertPosition: ItemProps["insertPosition"];
    value: ItemProps["value"];
    onRemove?: () => void;
  }) => ReactElement;
}

const Item = memo(
  forwardRef<HTMLLIElement, ItemProps>(
    (
      {
        color,
        dragOverlay,
        dragging,
        disabled,
        fadeIn,
        handle,
        handleProps,
        height,
        index,
        listeners,
        onRemove,
        renderItem,
        sorting,
        insertPosition,
        style,
        transition,
        transform,
        value,
        wrapperStyle,
        ...props
      },
      ref,
    ) => {
      const agenticConfig = useConfig();
      const prefixCls = agenticConfig.getPrefixCls("upload");

      useEffect(() => {
        if (!dragOverlay) {
          return;
        }

        document.body.style.cursor = "grabbing";

        return () => {
          document.body.style.cursor = "";
        };
      }, [dragOverlay]);

      return renderItem ? (
        renderItem({
          dragOverlay: Boolean(dragOverlay),
          dragging: Boolean(dragging),
          sorting: Boolean(sorting),
          index,
          fadeIn: Boolean(fadeIn),
          listeners,
          ref,
          disabled,
          color,
          style,
          // 透传 wrapperStyle，使外层 wrapper 承载的拖拽半透明占位样式生效
          wrapperStyle,
          transform,
          transition,
          insertPosition,
          value,
          onRemove,
        })
      ) : (
        <li
          className={classNames(
            `${prefixCls}-dnd-item-item-wrapper`,
            fadeIn && `${prefixCls}-dnd-item-item-fade-in`,
            sorting && `${prefixCls}-sorting`,
            dragOverlay && `${prefixCls}-dnd-item-item-drag-overlay`,
          )}
          style={
            {
              ...wrapperStyle,
              transition: [transition, wrapperStyle?.transition]
                .filter(Boolean)
                .join(", "),
              "--translate-x": transform
                ? `${Math.round(transform.x)}px`
                : undefined,
              "--translate-y": transform
                ? `${Math.round(transform.y)}px`
                : undefined,
              "--scale-x": transform?.scaleX
                ? `${transform.scaleX}`
                : undefined,
              "--scale-y": transform?.scaleY
                ? `${transform.scaleY}`
                : undefined,
              "--index": index,
              "--color": color,
            } as React.CSSProperties
          }
          ref={ref}
        >
          <div
            className={classNames(
              `${prefixCls}-dnd-item-item-item`,
              dragging && `${prefixCls}-dnd-item-item-dragging`,
              handle && `${prefixCls}-dnd-item-item-with-handle`,
              dragOverlay && `${prefixCls}-dnd-item-item-drag-overlay`,
              disabled && `${prefixCls}-dnd-item-item-disabled`,
              color && `${prefixCls}-dnd-item-item-color`,
            )}
            style={style}
            data-cypress="draggable-item"
            {...(!handle ? listeners : undefined)}
            {...props}
            tabIndex={!handle ? 0 : undefined}
          >
            {value}
          </div>
        </li>
      );
    },
  ),
);

export default Item;
