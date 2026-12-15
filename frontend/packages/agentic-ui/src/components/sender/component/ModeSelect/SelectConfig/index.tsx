/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../../config-provider";
import type { FC } from "react";

import cn from "clsx";
import { Select, type SelectProps } from "@arco-design/web-react";

export type SelectConfigProps = SelectProps;

const SelectConfig: FC<SelectConfigProps> = ({
  className,
  triggerProps,
  ...restSelectProps
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");
  return (
    <Select
      className={cn(
        `${prefixCls}-mode-select-select-config--select-config`,
        className,
      )}
      triggerProps={{
        className: `${prefixCls}-mode-select-select-config--popup-wrapper`,
        autoAlignPopupMinWidth: true,
        autoAlignPopupWidth: false,
        position: "bl",
        ...triggerProps,
      }}
      {...restSelectProps}
    />
  );
};

export default SelectConfig;
