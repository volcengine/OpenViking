/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
/** biome-ignore-all lint/a11y/useMediaCaption: media is decorative; no caption track */
"use client";

import { useConfig } from "../config-provider";

import React from "react";
import { clsx } from "clsx";
import { MediaProps } from "./types";
import Video from "./Video";
import VideoError from "./VideoError";

/** Media component
 * Renders an image or video with optional preview and mask.
 * On hover, it highlights content (approx. #fff at 10%) via brightness.
 */
const Media: React.FC<MediaProps> = ({
  wrapperClassName,
  wrapperStyle,
  className,
  type,
  src,
  alt,
  mask,
  previewEnabled,
  showPlayButton = true,
  onClick,
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("media");

  return (
    <div
      className={clsx(
        `${prefixCls}-media-1`,
        `${prefixCls}-media-2`,
        {
          [`${prefixCls}-media-3`]: previewEnabled,
        },
        wrapperClassName,
      )}
      style={wrapperStyle}
      onClick={onClick}
    >
      {type === "image" ? (
        <img
          className={clsx(`${prefixCls}-media-4`, className)}
          src={src}
          alt={alt}
        />
      ) : (
        <div className={`${prefixCls}-media-5`}>
          <Video
            className={clsx(`${prefixCls}-media-6`, className)}
            src={src}
            errorNode={
              <VideoError
                description={null}
                className={`${prefixCls}-media-7`}
              ></VideoError>
            }
          ></Video>
          {showPlayButton && (
            <div className={`${prefixCls}-media-8`}>
              <div className={`${prefixCls}-media-9`} />
            </div>
          )}
        </div>
      )}
      {mask && <div className={`${prefixCls}-media-10`}>{mask}</div>}
    </div>
  );
};

export default Media;
