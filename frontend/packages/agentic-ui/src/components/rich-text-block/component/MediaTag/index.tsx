/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../config-provider";
import type React from "react";

import cn from "clsx";

import MediaIcon, { type MediaIconProps } from "../MediaIcon";
import type { TagType } from "../../rich-text";

interface MediaTagProps extends React.HTMLAttributes<HTMLSpanElement> {
  label: string;
  tagType?: TagType;
  src?: string;
  classname?: string;
  style?: React.CSSProperties;
  textStyle?: React.CSSProperties;
  mediaIconProps?: MediaIconProps;
}

const MediaTag = (props: MediaTagProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("mediaTag");

  const {
    label,
    tagType,
    className,
    classname,
    style,
    textStyle,
    mediaIconProps,
    src,
    ...restProps
  } = props;

  function getMediaConfig(): {
    tagCls: string;
  } {
    switch (tagType) {
      case "video":
        return {
          tagCls: `${prefixCls}-videoTag`,
        };
      case "image":
        return {
          tagCls: `${prefixCls}-imageTag`,
        };
      case "audio":
        return { tagCls: `${prefixCls}-voiceTag` };
      default:
        return { tagCls: "" };
    }
  }
  const { tagCls } = getMediaConfig();

  return (
    <span
      {...restProps}
      className={cn(prefixCls, tagCls, classname, className)}
      style={style}
    >
      {tagType ? (
        <MediaIcon type={tagType} src={src} {...mediaIconProps} />
      ) : null}
      <span className={`${prefixCls}-label`} style={textStyle}>
        {label}
      </span>
    </span>
  );
};

export default MediaTag;
