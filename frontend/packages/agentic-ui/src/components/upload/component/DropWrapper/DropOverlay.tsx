/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../config-provider";
import classNames from "clsx";
import { FilePlus2 } from "lucide-react";
import { useT } from "../../../../i18n";
import type { DropOverlayProps } from "./interface";

/**
 * 拖拽落区浮层 UI（codex 同款）：半透明遮罩 + 居中卡片。
 * 纯展示组件，可通过 text / icon / className 定制。
 */
const DropOverlay = ({
  visible,
  text,
  icon,
  className,
  style,
}: DropOverlayProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("upload");

  const t = useT("upload");
  if (!visible) {
    return null;
  }
  return (
    <div
      className={classNames(`${prefixCls}-drop-wrapper--overlay`, className)}
      style={style}
    >
      <div className={`${prefixCls}-drop-wrapper--card`}>
        <span className={`${prefixCls}-drop-wrapper--icon`}>
          {icon ?? <FilePlus2 size={18} strokeWidth={1.8} />}
        </span>
        <span>{text ?? t("dropHint")}</span>
      </div>
    </div>
  );
};

export default DropOverlay;
