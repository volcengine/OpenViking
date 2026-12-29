/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../config-provider";
import classNames from "clsx";
import { ReactComponent as IconRightArrow } from "./right_arrow.svg";

type HelperProps = {
  textList: string[];
  onClick?: (val: string) => void;
};

export const Helper = (prop: HelperProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const { onClick, textList } = prop;
  return (
    <div
      className={classNames(
        `${prefixCls}-helper--wrapper`,
        `${prefixCls}-component-helper-index-1`,
      )}
    >
      {textList.map((text, index) => (
        <div
          key={index}
          onClick={() => {
            onClick?.(text);
          }}
          className={`${prefixCls}-helper--item`}
        >
          {text}
          <IconRightArrow className={`${prefixCls}-component-helper-index-2`} />
        </div>
      ))}
    </div>
  );
};
