/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../config-provider";
import { CSSProperties, FC, PropsWithChildren, ReactNode } from "react";

import classNames from "clsx";

import { ReactComponent as PlusIcon } from "../../../../assets/richText/plus.svg";
export interface SelectFileBtnProps {
  style?: CSSProperties;
  className?: string | string[];
  icon?: ReactNode;
  disabled?: boolean;
  onClick?: () => void;
}

const SelectFileBtn: FC<PropsWithChildren<SelectFileBtnProps>> = ({
  style,
  className,
  icon = <PlusIcon />,
  disabled,
  onClick,
  children,
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("upload");
  return (
    <div
      className={classNames(
        `${prefixCls}-uploader--uploader-btn`,
        {
          [`${prefixCls}-uploader--disabled`]: disabled,
        },
        className,
      )}
      style={style}
      onClick={onClick}
    >
      {icon ? <div>{icon}</div> : null}
      {children}
    </div>
  );
};

export default SelectFileBtn;
