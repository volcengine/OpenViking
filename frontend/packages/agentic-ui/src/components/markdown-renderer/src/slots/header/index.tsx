/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import clsx from "clsx";
import { useConfig } from "../../../../config-provider";
import React from "react";

import type { MDRendererHeaderProps } from "../../types";

export const Header = ({
  className,
  children,
  node,
}: MDRendererHeaderProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("markdown");

  const TagName = (node.tagName || "h1") as React.ElementType;

  return (
    <TagName className={clsx(`${prefixCls}__heading`, className)}>
      {children}
    </TagName>
  );
};

export default Header;
