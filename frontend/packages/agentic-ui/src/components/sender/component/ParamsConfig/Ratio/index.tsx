/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../../config-provider";
import type { OptionItem, Ratio } from "../interface";
import RadioGroupConfig, {
  type RadioGroupConfigProps,
} from "../RadioGroupConfig";
import classNames from "clsx";
import RatioIcon from "./RatioIcon";

export type RatioConfigProps = RadioGroupConfigProps & {
  options: OptionItem<Ratio>[];
};

const RatioConfig = (props: RatioConfigProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const { options, ...restRadioGroupProps } = props;

  function renderOption(item: OptionItem<Ratio>) {
    const isObject = typeof item === "object";

    const value = isObject ? item.value : item;
    const label = isObject ? item.label : value;
    const tip = isObject ? item.tip : undefined;

    function renderLabel() {
      return (
        <span
          className={classNames({
            [`${prefixCls}-component-params-config-ratio-index-1`]: tip,
          })}
        >
          {label}
        </span>
      );
    }

    return (
      <div
        className={classNames(
          `${prefixCls}-component-params-config-ratio-index-2`,
          {
            [`${prefixCls}-component-params-config-ratio-index-3`]: true,
          },
        )}
      >
        {
          <RatioIcon
            className={`${prefixCls}-component-params-config-ratio-index-4`}
            ratio={value}
          />
        }
        <div
          className={agenticConfig.getPrefixCls(
            "sender-component-params-config-ratio-index-appearance-1",
          )}
        >
          {renderLabel()}
        </div>
      </div>
    );
  }

  return (
    <RadioGroupConfig
      isFullBgc={true}
      autoWrap={false}
      options={options}
      renderOption={renderOption as any}
      {...restRadioGroupProps}
    />
  );
};

export default RatioConfig;
