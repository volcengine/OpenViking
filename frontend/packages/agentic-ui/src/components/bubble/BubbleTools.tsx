/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import Dropdown from "@arco-design/web-react/es/Dropdown";
import clsx from "clsx";
import {
  Anchor,
  Check,
  Copy,
  Ellipsis,
  Split,
  Square,
  ThumbsDown,
  ThumbsUp,
  Volume2,
} from "lucide-react";
import { forwardRef, Fragment, useEffect, useRef, useState } from "react";
import type { KeyboardEvent, ReactElement } from "react";
import useCopy from "../../hooks/use-copy";
import { useConfig } from "../config-provider";
import { Tooltip, TooltipContent, TooltipTrigger } from "../tooltip";
import type {
  BubbleToolsBuiltinItem,
  BubbleToolsLabels,
  BubbleToolsMenuItem,
  BubbleToolsProps,
} from "./types";

const defaultItems: readonly BubbleToolsBuiltinItem[] = [
  "copy",
  "feedback",
  "readAloud",
  "more",
];

const defaultLabels: BubbleToolsLabels = {
  copy: "复制回复",
  copied: "已复制",
  copyFailed: "复制失败，请重试",
  feedback: "评价回复",
  readAloud: "朗读",
  stopReading: "停止朗读",
  more: "更多操作",
  branch: "分支到新聊天",
  hooks: "钩子统计信息",
};

const focusFirstMenuItem = (node: HTMLDivElement | null) => {
  node
    ?.querySelector<HTMLButtonElement>("button:not(:disabled)")
    ?.focus({ preventScroll: true });
};

export const BubbleTools = forwardRef<HTMLDivElement, BubbleToolsProps>(
  (
    {
      items = defaultItems,
      children,
      copyText,
      onCopy,
      onFeedback,
      onReadAloud,
      reading = false,
      moreItems,
      onMoreSelect,
      time,
      labels,
      disabled = false,
      className,
      ...rest
    },
    ref,
  ) => {
    const { getPrefixCls, getPopupContainer } = useConfig();
    const prefixCls = getPrefixCls("bubble-tools");
    const text = { ...defaultLabels, ...labels };
    const { copy, copied, failed } = useCopy(1500);
    const [moreOpen, setMoreOpen] = useState(false);
    const moreButton = useRef<HTMLButtonElement>(null);
    const menuItems: BubbleToolsMenuItem[] = moreItems ?? [
      { key: "branch", label: text.branch, icon: <Split /> },
      { key: "hooks", label: text.hooks, icon: <Anchor /> },
    ];
    const hasCustomChildren = children !== undefined;
    const hasMore = !hasCustomChildren && items.includes("more");
    const menuOpen = moreOpen && hasMore && !disabled && menuItems.length > 0;
    const copyLabel = copied
      ? text.copied
      : failed
        ? text.copyFailed
        : text.copy;
    const readLabel = reading ? text.stopReading : text.readAloud;

    useEffect(() => {
      if (disabled || !hasMore || menuItems.length === 0) setMoreOpen(false);
    }, [disabled, hasMore, menuItems.length]);

    const tooltip = (label: string, button: ReactElement) => (
      <Tooltip>
        <TooltipTrigger asChild>{button}</TooltipTrigger>
        <TooltipContent
          side="top"
          sideOffset={6}
          showArrow={false}
          className={`${prefixCls}__tooltip`}
        >
          {label}
        </TooltipContent>
      </Tooltip>
    );

    const closeMenu = () => {
      setMoreOpen(false);
      moreButton.current?.focus();
    };

    const handleMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key === "Escape" || event.key === "Tab") {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
        }
        closeMenu();
        return;
      }
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const buttons = Array.from(
        event.currentTarget.querySelectorAll<HTMLButtonElement>(
          "button:not(:disabled)",
        ),
      );
      const current = buttons.indexOf(
        document.activeElement as HTMLButtonElement,
      );
      const next =
        event.key === "Home"
          ? 0
          : event.key === "End"
            ? buttons.length - 1
            : (current +
                (event.key === "ArrowDown" ? 1 : -1) +
                buttons.length) %
              buttons.length;
      buttons[next]?.focus();
    };

    const builtinItems: Record<BubbleToolsBuiltinItem, ReactElement> = {
      copy: tooltip(
        copyLabel,
        <button
          type="button"
          className={`${prefixCls}__button`}
          aria-label={copyLabel}
          disabled={disabled || copyText === undefined}
          onClick={async () => {
            if (copyText !== undefined) {
              const success = await copy(copyText);
              onCopy?.(success);
            }
          }}
        >
          {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
        </button>,
      ),
      feedback: tooltip(
        text.feedback,
        <button
          type="button"
          className={`${prefixCls}__button`}
          aria-label={text.feedback}
          disabled={disabled || !onFeedback}
          onClick={onFeedback}
        >
          <span className={`${prefixCls}__feedback-icon`} aria-hidden="true">
            <ThumbsUp />
            <ThumbsDown />
          </span>
        </button>,
      ),
      readAloud: tooltip(
        readLabel,
        <button
          type="button"
          className={`${prefixCls}__button`}
          aria-label={readLabel}
          aria-pressed={reading}
          disabled={disabled || !onReadAloud}
          onClick={onReadAloud}
        >
          {reading ? (
            <Square aria-hidden="true" />
          ) : (
            <Volume2 aria-hidden="true" />
          )}
        </button>,
      ),
      more: (
        <Dropdown
          trigger="click"
          position="tl"
          popupVisible={menuOpen}
          onVisibleChange={setMoreOpen}
          disabled={disabled || menuItems.length === 0}
          getPopupContainer={getPopupContainer}
          triggerProps={{ escToClose: true, className: `${prefixCls}__popup` }}
          droplist={
            <div
              ref={focusFirstMenuItem}
              className={`${prefixCls}__menu`}
              role="menu"
              aria-label={text.more}
              onKeyDown={handleMenuKeyDown}
            >
              {menuItems.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  role="menuitem"
                  className={`${prefixCls}__menu-item`}
                  disabled={disabled || item.disabled || !onMoreSelect}
                  onClick={() => {
                    closeMenu();
                    onMoreSelect?.(item.key);
                  }}
                >
                  {item.icon && (
                    <span
                      className={`${prefixCls}__menu-icon`}
                      aria-hidden="true"
                    >
                      {item.icon}
                    </span>
                  )}
                  {item.label}
                </button>
              ))}
            </div>
          }
        >
          <button
            ref={moreButton}
            type="button"
            className={`${prefixCls}__button`}
            aria-label={text.more}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                setMoreOpen(true);
              }
            }}
          >
            <Ellipsis aria-hidden="true" />
          </button>
        </Dropdown>
      ),
    };

    return (
      <div
        ref={ref}
        className={clsx(prefixCls, menuOpen && `${prefixCls}--open`, className)}
        {...rest}
      >
        {hasCustomChildren
          ? children
          : items.map((item) => (
              <Fragment
                key={
                  typeof item === "string"
                    ? `builtin:${item}`
                    : `custom:${item.key}`
                }
              >
                {typeof item === "string"
                  ? builtinItems[item]
                  : tooltip(
                      item.label,
                      <button
                        type="button"
                        className={`${prefixCls}__button`}
                        aria-label={item.label}
                        aria-pressed={item.active}
                        disabled={disabled || item.disabled || !item.onClick}
                        onClick={item.onClick}
                      >
                        <span aria-hidden="true">{item.icon}</span>
                      </button>,
                    )}
              </Fragment>
            ))}
        {time != null && <span className={`${prefixCls}__time`}>{time}</span>}
      </div>
    );
  },
);

BubbleTools.displayName = "BubbleTools";
