/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../../../config-provider";
import { type CSSProperties, type FC, useMemo } from "react";

import cn from "clsx";

import { ReactComponent as OneOneIcon } from "../../../../../../assets/richText/one_one.svg";
import { ReactComponent as TwoThreeIcon } from "../../../../../../assets/richText/two_three.svg";
import { ReactComponent as ThreeFourIcon } from "../../../../../../assets/richText/three_four.svg";
import { ReactComponent as NineSixteenIcon } from "../../../../../../assets/richText/nine_sixteen.svg";
import { ReactComponent as TwentyOneNineIcon } from "../../../../../../assets/richText/twentyone_nine.svg";
import { ReactComponent as AdaptiveIcon } from "../../../../../../assets/richText/adaptive.svg";

import { Ratio } from "../../interface";

export interface RatioIconProps {
  className?: string;
  style?: CSSProperties;
  ratio: Ratio;
}

const RatioIcon: FC<RatioIconProps> = ({ className, style, ratio }) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const iconElem = useMemo(() => {
    switch (ratio) {
      case Ratio.Ratio_1_1:
        return (
          <OneOneIcon
            className={cn(
              `${prefixCls}-component-params-config-ratio-ratio-icon-index-1`,
              className,
            )}
            style={style}
          />
        );
      case Ratio.Ratio_2_3:
        return (
          <TwoThreeIcon
            className={cn(
              `${prefixCls}-component-params-config-ratio-ratio-icon-index-2`,
              className,
            )}
            style={style}
          />
        );
      case Ratio.Ratio_3_2:
        return (
          <TwoThreeIcon
            className={cn(
              `${prefixCls}-component-params-config-ratio-ratio-icon-index-3`,
              className,
            )}
            style={style}
          />
        );
      case Ratio.Ratio_3_4:
        return (
          <ThreeFourIcon
            className={cn(
              `${prefixCls}-component-params-config-ratio-ratio-icon-index-4`,
              className,
            )}
            style={style}
          />
        );
      case Ratio.Ratio_4_3:
        return (
          <ThreeFourIcon
            className={cn(
              `${prefixCls}-component-params-config-ratio-ratio-icon-index-5`,
              className,
            )}
            style={style}
          />
        );
      case Ratio.Ratio_9_16:
        return (
          <NineSixteenIcon
            className={cn(
              `${prefixCls}-component-params-config-ratio-ratio-icon-index-6`,
              className,
            )}
            style={style}
          />
        );
      case Ratio.Ratio_16_9:
        return (
          <NineSixteenIcon
            className={cn(
              `${prefixCls}-component-params-config-ratio-ratio-icon-index-7`,
              className,
            )}
            style={style}
          />
        );
      case Ratio.Ratio_21_9:
        return (
          <TwentyOneNineIcon
            className={cn(
              `${prefixCls}-component-params-config-ratio-ratio-icon-index-8`,
              className,
            )}
            style={style}
          />
        );
      case Ratio.Ratio_Adaptive:
        return (
          <AdaptiveIcon
            className={cn(
              `${prefixCls}-component-params-config-ratio-ratio-icon-index-9`,
              className,
            )}
            style={style}
          />
        );
      default:
        return (
          <OneOneIcon
            className={cn(
              `${prefixCls}-component-params-config-ratio-ratio-icon-index-10`,
              className,
            )}
            style={style}
          />
        );
    }
  }, [ratio, className, style, prefixCls]);

  return iconElem;
};

export default RatioIcon;
