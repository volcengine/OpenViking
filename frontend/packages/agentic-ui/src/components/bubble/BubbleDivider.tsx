/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../config-provider";
import clsx from "clsx";
import { forwardRef } from "react";

import type { BubbleDividerProps } from "./types";

const InfoIcon = () => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("bubble");
  return (
    <svg
      className={`${prefixCls}-divider__icon-svg`}
      viewBox="0 0 18 18"
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="9" cy="9" r="6.5" />
      <path d="M9 8.25v4.25" />
      <path d="M9 5.5h.01" />
    </svg>
  );
};

/**
 * BubbleDivider 气泡分割线 / 系统提示
 *
 * 迁移自 @ve-design/react 的 ve-bubble-divider Web Component：
 * type="divider" 渲染带居中标签的分割线；type="notice" 渲染带图标、消息、
 * 可选操作按钮的系统提示卡片。原 ve-bubble-divider-action 事件改为 onAction 回调。
 */
export const BubbleDivider = forwardRef<HTMLDivElement, BubbleDividerProps>(
  (
    {
      type = "divider",
      showLabel = true,
      message = "",
      actionText = "",
      showAction = false,
      status = "default",
      label,
      icon,
      action,
      children,
      onAction,
      className,
      ...rest
    },
    ref,
  ) => {
    const agenticConfig = useConfig();
    const prefixCls = agenticConfig.getPrefixCls("bubble");

    const rootClassName = clsx(
      `${prefixCls}-divider`,
      `${prefixCls}-divider--${type}`,
      type === "notice" && `${prefixCls}-divider--${status}`,
      className,
    );

    if (type === "notice") {
      const hasActionContent =
        action !== undefined && action !== null && action !== false;
      const shouldRenderAction = showAction || hasActionContent;
      const messageContent =
        children !== undefined && children !== null && children !== false
          ? children
          : message;

      return (
        <div ref={ref} className={rootClassName} {...rest}>
          <div className={`${prefixCls}-divider__body`}>
            <span className={`${prefixCls}-divider__icon`}>
              {icon ?? <InfoIcon />}
            </span>
            <span className={`${prefixCls}-divider__message`}>
              {messageContent}
            </span>
          </div>
          {shouldRenderAction ? (
            <button
              type="button"
              className={`${prefixCls}-divider__action`}
              onClick={() => onAction?.({ type, status })}
            >
              {hasActionContent ? action : actionText}
            </button>
          ) : null}
        </div>
      );
    }

    // type === "divider"
    return (
      <div ref={ref} className={rootClassName} {...rest}>
        <div className={`${prefixCls}-divider__line`} />
        {showLabel ? (
          <span className={`${prefixCls}-divider__label`}>{label}</span>
        ) : null}
        <div className={`${prefixCls}-divider__line`} />
      </div>
    );
  },
);

BubbleDivider.displayName = "BubbleDivider";
