/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";
import { useConfig } from "../config-provider";

import type { Key, ReactElement } from "react";

import { DefaultSideMenu } from "./components/side-menu/DefaultSideMenu";
import { useSideMenuController } from "./hooks/use-side-menu-controller";
import type { ChatMessageListSideMenuProps } from "./types/side-menu";

/**
 * Stable-key message timeline navigation. Its active marker changes only when a
 * consumer controls `activeKey` or the user explicitly activates a marker.
 */
export function ChatMessageListSideMenu<TItem, TKey extends Key>(
  props: ChatMessageListSideMenuProps<TItem, TKey>,
): ReactElement {
  const agenticConfig = useConfig();

  const controller = useSideMenuController(props);
  const { className, getItemKey, render, side = "right", style } = props;

  if (render) {
    return (
      <div
        className={[
          className,
          agenticConfig.getPrefixCls(
            "message-list-chat-message-list-side-menu-appearance-1",
          ),
        ]
          .filter(Boolean)
          .join(" ")}
        data-chat-message-list-side-menu=""
        data-custom="true"
        data-side={side}
        style={{ ...style }}
      >
        {render(controller)}
      </div>
    );
  }

  return (
    <DefaultSideMenu
      ariaLabel={props.ariaLabel}
      className={className}
      controller={controller}
      emptyState={props.emptyState}
      getItemDescription={props.getItemDescription}
      getItemKey={getItemKey}
      getItemLabel={props.getItemLabel}
      markerClassName={props.markerClassName}
      navigationKey={props.navigationKey}
      overscan={props.overscan}
      railClassName={props.railClassName}
      railStyle={props.railStyle}
      slots={props.slots}
      style={style}
    />
  );
}
