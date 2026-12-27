/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import type { FormItemProps, PopoverProps } from "@arco-design/web-react";
import type { ReactNode } from "react";
import type { RadioGroupConfigProps } from "./RadioGroupConfig";
import type { SliderConfigProps } from "./SliderConfig";
import type { RatioConfigProps } from "./Ratio";

export enum Ratio {
  Ratio_Adaptive = "adaptive",
  Ratio_1_1 = "1:1",
  Ratio_3_4 = "3:4",
  Ratio_4_3 = "4:3",
  Ratio_16_9 = "16:9",
  Ratio_9_16 = "9:16",
  Ratio_2_3 = "2:3",
  Ratio_3_2 = "3:2",
  Ratio_21_9 = "21:9",
}

export type OptionItem<T = string | number> =
  | T
  | {
      label: ReactNode;
      value: T;
      disabled?: boolean;
      tip?: ReactNode;
    };

export type MultiConfigRenderContext = {
  isPanelOpen: boolean;
  closePanel: () => void;
  disabled: boolean;
};

export type ConfigItemType = "ratio" | "radio" | "slider" | "custom";

export interface ConfigItem {
  key?: string;
  type: ConfigItemType;
  visible?: boolean;
  showInTrigger?: boolean;
  showInPanel?: boolean;
  divider?: boolean;
  field?: string;
  label?: ReactNode;
  formItemProps?: FormItemProps;
  componentProps?: RadioGroupConfigProps | SliderConfigProps | RatioConfigProps;
  triggerRender?: (
    value: any,
    options: {
      ctx: MultiConfigRenderContext;
      item: ConfigItem;
      index: number;
    },
  ) => ReactNode;
  render?: (
    values: any,
    options: {
      ctx: MultiConfigRenderContext;
      item: ConfigItem;
      index: number;
    },
  ) => ReactNode;
}

export type ParamsConfigProps = {
  className?: string;
  contentWrapperClassName?: string;
  disabled?: boolean;
  disabledReason?: ReactNode;

  popoverProps?: Omit<
    PopoverProps,
    "popupVisible" | "onVisibleChange" | "content" | "children"
  >;
  items?: ConfigItem[];
  values?: Record<string, any>;
  onChange?: (values: Record<string, any>) => void;
  defaultValue?: Record<string, any>;
};
