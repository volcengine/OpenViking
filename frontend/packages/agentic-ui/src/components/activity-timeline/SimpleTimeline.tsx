/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import clsx from "clsx";
import { Circle } from "lucide-react";
import { useT } from "../../i18n";
import { useConfig } from "../config-provider";
import { ActivityStatusIcon, isActivityStatus } from "./ActivityStatusIcon";
import type { SimpleTimelineProps } from "./types";

export function SimpleTimeline({
  items,
  renderIcon,
  className,
  style,
  empty = null,
}: SimpleTimelineProps) {
  const prefixCls = useConfig().getPrefixCls("activity-simple-timeline");
  const t = useT("activityTimeline");

  if (items.length === 0) return empty;

  return (
    // biome-ignore lint/a11y/noRedundantRoles: Safari 在 list-style: none 时需要显式 role 保留列表语义。
    <ol className={clsx(prefixCls, className)} style={style} role="list">
      {items.map((item, index) => {
        const builtInStatus = isActivityStatus(item.status);
        const icon = renderIcon?.(item, index);
        const statusLabel =
          item.statusLabel ??
          (builtInStatus ? t(`status.${item.status}`) : item.status);
        const hasContent =
          item.content != null &&
          typeof item.content !== "boolean" &&
          item.content !== "";

        return (
          <li
            className={clsx(
              `${prefixCls}-item`,
              !hasContent && `${prefixCls}-item--without-content`,
              item.className,
            )}
            data-status={item.status}
            key={item.id}
            style={item.style}
          >
            <span
              aria-label={statusLabel}
              className={`${prefixCls}-icon`}
              role="img"
            >
              <span aria-hidden="true">
                {icon !== undefined ? (
                  icon
                ) : isActivityStatus(item.status) ? (
                  <ActivityStatusIcon status={item.status} />
                ) : (
                  <Circle aria-hidden size={14} />
                )}
              </span>
            </span>
            <div className={`${prefixCls}-title`}>{item.title}</div>
            {hasContent && (
              <div className={`${prefixCls}-content`}>{item.content}</div>
            )}
          </li>
        );
      })}
    </ol>
  );
}
