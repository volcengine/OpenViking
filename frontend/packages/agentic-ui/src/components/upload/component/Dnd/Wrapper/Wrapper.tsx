/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../../config-provider";
import React, { FC } from "react";

import classNames from "clsx";

interface WrapperProps {
  children: React.ReactNode;
  center?: boolean;
  style?: React.CSSProperties;
}

const Wrapper: FC<WrapperProps> = ({ children, center, style }) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("upload");
  return (
    <div
      className={classNames(
        `${prefixCls}-dnd-wrapper-wrapper-wrapper`,
        center && `${prefixCls}-dnd-wrapper-wrapper-center`,
      )}
      style={style}
    >
      {children}
    </div>
  );
};

export default Wrapper;
