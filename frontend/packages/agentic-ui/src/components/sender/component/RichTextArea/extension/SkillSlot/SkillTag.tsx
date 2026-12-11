/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../../../config-provider";
import { Tooltip } from "@arco-design/web-react";
import type { ReactNode } from "react";

import { cn } from "../../../../../../utils";

export type SkillTagProps = {
  label: ReactNode;
  tips?: string;
  className?: string;
};

const SkillTag = (props: SkillTagProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const { label, tips, className } = props;

  const content = (
    <span
      className={cn(
        `${prefixCls}-rich-text-area-extension-skill-slot--skill-tag`,
        className,
      )}
    >
      / {label}
    </span>
  );

  if (!tips) {
    return content;
  }

  return (
    <Tooltip content={tips} position="top">
      {content}
    </Tooltip>
  );
};

export default SkillTag;
