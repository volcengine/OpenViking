/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../../config-provider";
import React, { forwardRef } from "react";

import classNames from "clsx";

export interface ListProps {
  children: React.ReactNode;
  columns?: number;
  style?: React.CSSProperties;
  horizontal?: boolean;
}

const List = forwardRef<HTMLUListElement, ListProps>(
  ({ children, columns = 1, horizontal = true, style }, ref) => {
    const agenticConfig = useConfig();
    const prefixCls = agenticConfig.getPrefixCls("upload");
    return (
      <ul
        ref={ref}
        className={classNames(
          `${prefixCls}-dnd-list-list-list`,
          horizontal && `${prefixCls}-dnd-list-list-horizontal`,
        )}
        style={
          {
            ...style,
            "--columns": columns,
          } as React.CSSProperties
        }
      >
        {children}
      </ul>
    );
  },
);

export default List;
