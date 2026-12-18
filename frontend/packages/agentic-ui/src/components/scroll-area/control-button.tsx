/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../config-provider";
import cn from "clsx";
import {
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ChevronUpIcon,
} from "lucide-react";

import { ControlButtonProps, ScrollDirection, ScrollEdge } from "./interface";

export const getControlPositionClassName = (
  prefixCls: string,
  direction: ScrollDirection,
  edge: ScrollEdge,
) => {
  if (direction === "horizontal") {
    return edge === "start"
      ? `${prefixCls}-control-button-1`
      : `${prefixCls}-control-button-2`;
  }

  return edge === "start"
    ? `${prefixCls}-control-button-3`
    : `${prefixCls}-control-button-4`;
};

const getControlIcon = (direction: ScrollDirection, edge: ScrollEdge) => {
  if (direction === "horizontal") {
    return edge === "start" ? ChevronLeftIcon : ChevronRightIcon;
  }

  return edge === "start" ? ChevronUpIcon : ChevronDownIcon;
};

const ControlButton = ({
  className,
  direction,
  edge,
  onClick,
}: ControlButtonProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("scroll-area");
  const Icon = getControlIcon(direction, edge);

  const controlButtonProps = {
    className: cn(`${prefixCls}-control-button`, className),
    onClick,
  };

  return <Icon {...controlButtonProps} />;
};

export default ControlButton;
