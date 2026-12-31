/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../../config-provider";
import {
  type CSSProperties,
  type FC,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { InputNumber, type InputNumberProps } from "@arco-design/web-react";
import cn from "clsx";

import Slider from "./Slider";

export interface SliderConfigProps {
  className?: string;
  style?: CSSProperties;
  step?: number;
  precision?: number;
  value?: number;
  defaultValue?: number;
  onChange?: (value: number) => void;
  min?: number;
  max?: number;
  disabled?: boolean;
  showInput?: boolean | InputNumberProps;
  formatTooltip?: ((value: number) => ReactNode) | undefined;
}

const SliderConfig: FC<SliderConfigProps> = ({
  className,
  step,
  precision,
  style,
  value,
  defaultValue,
  onChange,
  min,
  max,
  disabled,
  showInput,
  formatTooltip,
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const shouldShowInput =
    typeof showInput === "undefined" ? true : Boolean(showInput);
  const inputNumberProps =
    typeof showInput === "object" ? showInput : undefined;

  const hasUncontrolledChangedRef = useRef(false);
  const resolvedMin = useMemo(
    () => (typeof min === "number" && Number.isFinite(min) ? min : 0),
    [min],
  );
  const resolvedMax = useMemo(
    () => (typeof max === "number" && Number.isFinite(max) ? max : undefined),
    [max],
  );
  const resolvedDefaultValue = useMemo(() => {
    const base =
      typeof defaultValue === "number" && Number.isFinite(defaultValue)
        ? defaultValue
        : (resolvedMin as number);
    const clampedMin = Math.max(base, resolvedMin);
    if (typeof resolvedMax === "number") {
      return Math.min(clampedMin, resolvedMax);
    }
    return clampedMin;
  }, [defaultValue, resolvedMax, resolvedMin]);

  const [uncontrolledValue, setUncontrolledValue] =
    useState<number>(resolvedDefaultValue);

  useEffect(() => {
    if (typeof value === "number") {
      return;
    }
    if (hasUncontrolledChangedRef.current) {
      return;
    }
    setUncontrolledValue(resolvedDefaultValue);
  }, [resolvedDefaultValue, value]);

  const effectiveValue = typeof value === "number" ? value : uncontrolledValue;

  const handleChange = (nextValue: number) => {
    onChange?.(nextValue);
    if (typeof value !== "number") {
      hasUncontrolledChangedRef.current = true;
      setUncontrolledValue(nextValue);
    }
  };

  return (
    <div
      className={cn(
        `${prefixCls}-params-config-slider-config--slider-config`,
        className,
      )}
      style={style}
    >
      <Slider
        disabled={disabled}
        step={step}
        precision={precision}
        min={min}
        max={max}
        value={effectiveValue}
        formatTooltip={formatTooltip}
        onChange={(val) => {
          if (Array.isArray(val)) {
            return;
          }
          handleChange(val);
        }}
      />
      {shouldShowInput ? (
        <InputNumber
          {...inputNumberProps}
          className={cn(
            `${prefixCls}-params-config-slider-config--input-number`,
            inputNumberProps?.className,
          )}
          disabled={disabled ?? inputNumberProps?.disabled}
          step={step}
          precision={precision}
          min={min}
          max={max}
          hideControl
          value={effectiveValue}
          onChange={(val) => {
            if (
              (typeof val === "undefined" || Number.isNaN(val)) &&
              typeof min !== "undefined"
            ) {
              handleChange(min);
              return;
            }
            handleChange(val as number);
          }}
        />
      ) : null}
    </div>
  );
};

export default SliderConfig;
