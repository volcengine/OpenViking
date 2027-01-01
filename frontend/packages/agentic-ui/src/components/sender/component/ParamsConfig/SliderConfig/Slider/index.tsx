/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../../../config-provider";
import {
  type CSSProperties,
  type ReactNode,
  useCallback,
  useMemo,
  useRef,
} from "react";

import { Tooltip } from "@arco-design/web-react";
import cx from "clsx";
import { clamp, round } from "lodash-es";

export interface SliderProps {
  min?: number;
  max?: number;
  step?: number;
  precision?: number;
  value?: number;
  onChange?: (value: number) => void;
  disabled?: boolean;
  formatTooltip?: ((value: number) => ReactNode) | undefined;
}

const Slider = ({
  min,
  max,
  step,
  precision,
  value,
  onChange,
  disabled,
  formatTooltip,
}: SliderProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const railRef = useRef<HTMLDivElement>(null);
  const isDraggingRef = useRef(false);

  const isDisabled = Boolean(disabled);
  const safeMin = useMemo(
    () => (Number.isFinite(min) ? (min as number) : 0),
    [min],
  );
  const safeMax = useMemo(() => {
    const fallbackMax = 100;
    const resolvedMax = Number.isFinite(max) ? (max as number) : fallbackMax;
    return resolvedMax < safeMin ? safeMin : resolvedMax;
  }, [max, safeMin]);
  const safeStep = useMemo(() => {
    const stepNumber = typeof step === "number" ? step : NaN;
    return Number.isFinite(stepNumber) && stepNumber > 0 ? stepNumber : 1;
  }, [step]);
  const safePrecision = useMemo(() => {
    const precisionNumber = typeof precision === "number" ? precision : NaN;
    return Number.isFinite(precisionNumber) && precisionNumber >= 0
      ? precisionNumber
      : 0;
  }, [precision]);
  const safeOnChange = useCallback(
    (nextValue: number) => onChange?.(nextValue),
    [onChange],
  );

  const normalizeValue = useCallback(
    (nextValue: number) => {
      const range = safeMax - safeMin;
      if (
        !Number.isFinite(nextValue) ||
        !Number.isFinite(range) ||
        range <= 0
      ) {
        return safeMin;
      }

      const stepped =
        safeMin + Math.round((nextValue - safeMin) / safeStep) * safeStep;
      const rounded = round(stepped, safePrecision);
      return clamp(rounded, safeMin, safeMax);
    },
    [safeMax, safeMin, safePrecision, safeStep],
  );

  const normalizedValue = useMemo(() => {
    const valueNumber = typeof value === "number" ? value : NaN;
    return normalizeValue(valueNumber);
  }, [normalizeValue, value]);

  const percent = useMemo(() => {
    const range = safeMax - safeMin;
    if (!Number.isFinite(range) || range <= 0) {
      return 0;
    }
    return clamp((normalizedValue - safeMin) / range, 0, 1);
  }, [safeMax, safeMin, normalizedValue]);

  const updateFromClientX = useCallback(
    (clientX: number) => {
      const railEl = railRef.current;
      if (!railEl) {
        return;
      }
      const rect = railEl.getBoundingClientRect();
      if (rect.width <= 0) {
        return;
      }
      const ratio = clamp((clientX - rect.left) / rect.width, 0, 1);
      const nextValue = safeMin + ratio * (safeMax - safeMin);
      safeOnChange(normalizeValue(nextValue));
    },
    [normalizeValue, safeMax, safeMin, safeOnChange],
  );

  return (
    <div
      className={cx(
        `${prefixCls}-params-config-slider-config-slider--mobile-slider`,
      )}
      style={{ ["--percent" as string]: `${percent * 100}%` } as CSSProperties}
      role="slider"
      tabIndex={isDisabled ? -1 : 0}
      aria-disabled={isDisabled}
      aria-valuemin={safeMin}
      aria-valuemax={safeMax}
      aria-valuenow={normalizedValue}
      aria-valuetext={String(normalizedValue)}
      onPointerDown={(event) => {
        if (isDisabled) {
          return;
        }
        if (event.pointerType === "mouse" && event.button !== 0) {
          return;
        }
        isDraggingRef.current = true;
        event.currentTarget.setPointerCapture(event.pointerId);
        updateFromClientX(event.clientX);
      }}
      onPointerMove={(event) => {
        if (isDisabled) {
          return;
        }
        if (!isDraggingRef.current) {
          return;
        }
        updateFromClientX(event.clientX);
      }}
      onPointerUp={(event) => {
        isDraggingRef.current = false;
        event.currentTarget.releasePointerCapture(event.pointerId);
      }}
      onPointerCancel={(event) => {
        isDraggingRef.current = false;
        event.currentTarget.releasePointerCapture(event.pointerId);
      }}
      onKeyDown={(event) => {
        if (isDisabled) {
          return;
        }
        if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
          event.preventDefault();
          safeOnChange(normalizeValue(normalizedValue - safeStep));
          return;
        }
        if (event.key === "ArrowRight" || event.key === "ArrowUp") {
          event.preventDefault();
          safeOnChange(normalizeValue(normalizedValue + safeStep));
          return;
        }
        if (event.key === "Home") {
          event.preventDefault();
          safeOnChange(normalizeValue(safeMin));
          return;
        }
        if (event.key === "End") {
          event.preventDefault();
          safeOnChange(normalizeValue(safeMax));
        }
      }}
    >
      <div
        className={`${prefixCls}-params-config-slider-config-slider--rail`}
        ref={railRef}
      >
        <div
          className={`${prefixCls}-params-config-slider-config-slider--bar`}
        />
      </div>
      <Tooltip
        content={formatTooltip?.(normalizedValue) ?? String(normalizedValue)}
        trigger="hover"
      >
        <div
          className={`${prefixCls}-params-config-slider-config-slider--thumb-wrapper`}
        >
          <div
            className={`${prefixCls}-params-config-slider-config-slider--thumb`}
          />
        </div>
      </Tooltip>
    </div>
  );
};

export default Slider;
