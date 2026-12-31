/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../config-provider";
import clsx from "clsx";
import React from "react";

import { ResourceCard, type ResourceCardProps } from "../resource-card";

export interface UserMessageFileListProps {
  items: Array<ResourceCardProps & { id?: string }>;
  className?: string;
  renderItem?: (item: ResourceCardProps, index: number) => React.ReactNode;
  keyPrefix?: string;
}

export const UserMessageFileList = ({
  items,
  className,
  renderItem,
  keyPrefix,
}: UserMessageFileListProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("user-message-file-list");

  return (
    <div className={clsx(`${prefixCls}-user-message-file-list-1`, className)}>
      {items.map((item, idx) => {
        if (renderItem) return renderItem(item, idx);
        const key =
          keyPrefix != null
            ? `${keyPrefix}resource-card-${idx}`
            : (item.id ?? item.url ?? `${idx}`);
        const { type, url, ...restProps } = item;
        return (
          <ResourceCard
            key={key}
            previewEnabled={item.previewEnabled ?? true}
            {...(type ? { type } : {})}
            {...(url ? { url } : {})}
            {...restProps}
          />
        );
      })}
    </div>
  );
};
