/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../../config-provider";
/* eslint-disable @typescript-eslint/no-explicit-any */
import type { CSSProperties, FC, ReactNode } from "react";

import { Popover, Radio, type RadioGroupProps } from "@arco-design/web-react";
import cn from "clsx";

import type { OptionItem } from "../interface";

export interface RadioGroupConfigProps extends RadioGroupProps {
  renderOption?: (
    item:
      | string
      | number
      | { label: ReactNode; value: any; disabled?: boolean; tip?: ReactNode },
  ) => ReactNode;
  isFullBgc?: boolean;
  /**
   * 是否自动换行
   * @default true
   */
  autoWrap?: boolean;
  countPerLine?: number;
  disabledReason?: string;
  options?: OptionItem[];
}

const RadioGroupConfig: FC<RadioGroupConfigProps> = ({
  className,
  renderOption,
  options,
  isFullBgc,
  autoWrap = true,
  countPerLine = 3,
  disabledReason,
  style,
  disabled,
  ...restRadioGroupProps
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");
  return (
    <Popover content={disabledReason} disabled={!(disabledReason && disabled)}>
      <Radio.Group
        className={cn(
          `${prefixCls}-params-config-radio-group-config--radio-group-config`,
          className,
          {
            [`${prefixCls}-params-config-radio-group-config--full-bgc`]:
              isFullBgc,
            [`${prefixCls}-params-config-radio-group-config--auto-wrap`]:
              autoWrap,
          },
        )}
        type="button"
        style={{ "--count": countPerLine, ...style } as CSSProperties}
        disabled={disabled}
        {...restRadioGroupProps}
      >
        {options?.map((item) => {
          if (typeof item === "object") {
            return (
              <Radio
                key={item.value}
                value={item.value}
                disabled={item.disabled}
              >
                <Popover content={item.tip} disabled={!item.tip}>
                  <div
                    className={`${prefixCls}-component-params-config-radio-group-config-index-1`}
                  >
                    {renderOption?.(item) ?? item.label}
                  </div>
                </Popover>
              </Radio>
            );
          }
          return (
            <Radio key={item.toString()} value={item}>
              <div
                className={`${prefixCls}-component-params-config-radio-group-config-index-2`}
              >
                {renderOption?.(item) ?? item}
              </div>
            </Radio>
          );
        })}
      </Radio.Group>
    </Popover>
  );
};

export default RadioGroupConfig;
