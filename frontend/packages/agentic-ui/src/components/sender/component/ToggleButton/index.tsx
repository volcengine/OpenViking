/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../config-provider";
import type React from "react";

import cn from "clsx";
import { useControllableValue } from "ahooks";

export type ToggleButtonProps = React.ComponentProps<"button"> & {
  active?: boolean;
  onChange?: (active: boolean) => void;
};
export const ToggleButton = (props: ToggleButtonProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const { children, disabled, className, active, ...rest } = props;

  const [isActive, setIsActive] = useControllableValue(props, {
    valuePropName: "active",
  });

  function onClick(e: React.MouseEvent<HTMLButtonElement>) {
    setIsActive(!isActive);
    rest.onClick?.(e);
  }

  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className={cn(
        `${prefixCls}-component-toggle-button-index-1`,
        `${prefixCls}-toggle-button--button`,
        {
          [`${prefixCls}-toggle-button--active`]: active,
          [`${prefixCls}-toggle-button--disabled`]: disabled,
        },
        className,
      )}
      {...rest}
    >
      {children}
    </button>
  );
};
