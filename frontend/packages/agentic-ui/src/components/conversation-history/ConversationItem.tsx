/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../config-provider";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import cn from "clsx";

import { ActionMenu } from "./ActionMenu";
import type { ConversationDataItem, ConversationItemProps } from "./interface";

const STATUS_ICONS: Record<
  NonNullable<ConversationDataItem["status"]>,
  React.ReactNode
> = {
  idle: <IdleIcon />,
  queued: <QueuedIcon />,
  loading: <LoadingIcon />,
  running: <LoadingIcon />,
  waiting_user: <WaitingIcon />,
  completed: <CompletedIcon />,
  error: <ErrorIcon />,
  failed: <ErrorIcon />,
  cancelled: <CancelledIcon />,
};

export function ConversationItem({
  record,
  onClick,
  onKeyDown,
  itemRef,
  prefix,
  statusRender,
  renderContent,
  marqueeLabelOnHover = false,
  actions,
  itemProps,
  className,
  style,
}: ConversationItemProps) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("conversation");

  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const {
    onBlur,
    onFocus,
    onKeyDown: itemOnKeyDown,
    onMouseEnter,
    onMouseLeave,
    ...restItemProps
  } = itemProps ?? {};

  const handleClick = useCallback(() => {
    if (record.disabled) return;
    onClick(record.value);
  }, [record.value, record.disabled, onClick]);

  const isActionsArray = Array.isArray(actions);
  const hasActions =
    !record.disabled &&
    (isActionsArray ? actions.length > 0 : typeof actions === "function");

  const renderPrefix = () => {
    if (prefix) {
      return <div className={`${prefixCls}-item-prefix`}>{prefix(record)}</div>;
    }
    if (record.status) {
      if (statusRender) {
        const customStatus = statusRender(record.status, record);
        if (customStatus == null) return null;
        return <div className={`${prefixCls}-item-prefix`}>{customStatus}</div>;
      }
      return (
        <div
          className={cn(
            `${prefixCls}-item-prefix`,
            `${prefixCls}-item-status-icon`,
            `${`${prefixCls}-item-status-icon`}-${record.status}`,
          )}
        >
          {STATUS_ICONS[record.status]}
        </div>
      );
    }
    return null;
  };

  return (
    <div
      ref={itemRef}
      {...restItemProps}
      className={cn(
        `${prefixCls}-item`,
        { [`${prefixCls}-item-disabled`]: record.disabled },
        className,
      )}
      style={style}
      onClick={handleClick}
      onFocus={(event) => {
        setFocused(true);
        onFocus?.(event);
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          setFocused(false);
        }
        onBlur?.(event);
      }}
      onKeyDown={(event) => {
        itemOnKeyDown?.(event);
        if (!event.defaultPrevented) {
          onKeyDown?.(event, record);
        }
      }}
      onMouseEnter={(event) => {
        setHovered(true);
        onMouseEnter?.(event);
      }}
      onMouseLeave={(event) => {
        setHovered(false);
        onMouseLeave?.(event);
      }}
    >
      {renderPrefix()}

      <div
        className={cn(`${prefixCls}-item-content`, {
          [`${prefixCls}-item-content-marquee`]:
            marqueeLabelOnHover && !renderContent,
        })}
      >
        {renderContent ? (
          renderContent(record)
        ) : marqueeLabelOnHover ? (
          <ConversationMarqueeLabel active={hovered || focused}>
            {record.label}
          </ConversationMarqueeLabel>
        ) : (
          record.label
        )}
      </div>

      {hasActions && (
        <div className={`${prefixCls}-item-suffix`}>
          {Array.isArray(actions) ? (
            <ActionMenu
              actions={actions}
              record={record}
              visible={hovered || focused}
            />
          ) : (
            actions?.(record, {
              focused,
              hovered,
              visible: hovered || focused,
            })
          )}
        </div>
      )}
    </div>
  );
}

function ConversationMarqueeLabel({
  active,
  children,
}: {
  active: boolean;
  children: ReactNode;
}) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("conversation");

  const viewportRef = useRef<HTMLDivElement>(null);
  const labelRef = useRef<HTMLSpanElement>(null);
  const [overflowDistance, setOverflowDistance] = useState(0);

  const measure = useCallback(() => {
    const viewport = viewportRef.current;
    const label = labelRef.current;
    if (!viewport || !label) return;
    setOverflowDistance(Math.max(0, label.scrollWidth - viewport.clientWidth));
  }, []);

  useEffect(() => {
    measure();
    const viewport = viewportRef.current;
    const label = labelRef.current;
    if (!viewport || !label || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    observer.observe(label);
    return () => observer.disconnect();
  }, [measure]);

  useEffect(() => {
    if (active) measure();
  }, [active, measure]);

  const overflowing = overflowDistance > 0;
  const duration = Math.max(4, overflowDistance / 28 + 1.5);
  const style = {
    "--agentic-conversation-marquee-distance": `${overflowDistance}px`,
    "--agentic-conversation-marquee-duration": `${duration}s`,
  } as CSSProperties;

  return (
    <div
      ref={viewportRef}
      className={`${prefixCls}-item-label-viewport`}
      data-marquee-active={active && overflowing ? "true" : undefined}
      data-marquee-overflow={overflowing ? "true" : "false"}
    >
      <span
        ref={labelRef}
        className={`${prefixCls}-item-label-marquee`}
        style={style}
      >
        {children}
      </span>
    </div>
  );
}

function IdleIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path
        d="M2 4C2 2.89543 2.89543 2 4 2H12C13.1046 2 14 2.89543 14 4V9.5C14 10.6046 13.1046 11.5 12 11.5H8.5L5 14V11.5H4C2.89543 11.5 2 10.6046 2 9.5V4Z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function LoadingIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path
        d="M8 2C4.68629 2 2 4.68629 2 8C2 11.3137 4.68629 14 8 14C11.3137 14 14 11.3137 14 8"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

function CompletedIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.5" />
      <path
        d="M5.5 8L7.2 9.7L10.5 6.3"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ErrorIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.5" />
      <path
        d="M8 5V8.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <circle cx="8" cy="10.75" r="0.75" fill="currentColor" />
    </svg>
  );
}

function QueuedIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.5" />
      <path
        d="M8 4.5V8L10.5 9.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function WaitingIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.5" />
      <path
        d="M6 5.5V10.5M10 5.5V10.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

function CancelledIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.5" />
      <path
        d="M5.5 5.5L10.5 10.5M10.5 5.5L5.5 10.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}
