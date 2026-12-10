/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";
import { useConfig } from "../config-provider";

import { clsx } from "clsx";
import React, { useState } from "react";

import { ReactComponent as MoreImageIcon } from "../../assets/media/more-image.svg";
import Media from "./Media";
import MediaPreview from "./MediaPreview";
import { MediaGroupProps } from "./types";

const MediaGroup: React.FC<MediaGroupProps> = ({
  className,
  style,
  mediaWrapperClassName,
  mediaWrapperStyle,
  mediaClassName,
  items,
  maxVisible = 6,
  previewEnabled,
  previewTip,
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("media");

  const [initialIndex, setInitialIndex] = useState(0);
  const [previewVisible, setPreviewVisible] = useState(false);

  const mediaList = items.slice(0, Math.min(items.length, maxVisible));

  const getMediaClassNames = (index: number) => {
    const len = mediaList.length;

    /*
      1. 当 mediaList 小于等于 3 张时，一行三张
        - 第一张的 border-top-left-radius、 border-bottom-left-radius为 12px
        - 第三张的 border-top-right-radius、 border-bottom-right-radius 为 12px
      2. 当 mediaList 等于 4 张时，一行两张，展示两行
        - 第一行的第一张的 border-top-left-radius 为 12px
        - 第一行的第二张的 border-top-right-radius 为 12px
        - 第二行的第一张的 border-bottom-left-radius 为 12px
        - 第二行的第二张的 border-bottom-right-radius 为 12px
      3. 当 mediaList 等于 5 张时，展示两行，第一行三张，第二行两张
        - 第一行的第一张的 border-top-left-radius 为 12px
        - 第一行的第三张的 border-top-right-radius 为 12px
        - 第二行的第一张的 border-bottom-left-radius 为 12px
        - 第二行的第二张的 border-bottom-right-radius 为 12px
        - 第二行只有两张，整体靠右对齐
      4. 当 mediaList 大于等于 6 张时，一行三张，展示两行，展示前 6 张，后面的用 + 号表示
        - 第一行的第一张的 border-top-left-radius 为 12px
        - 第一行的第三张的 border-top-right-radius 为 12px
        - 第二行的第一张的 border-bottom-left-radius 为 12px
        - 第二行的第三张的 border-bottom-right-radius 为 12px
    */
    return clsx({
      [`${prefixCls}-media-group-1`]: index === 0,
      [`${prefixCls}-media-group-2`]:
        (len <= 3 && index === len - 1) ||
        (len === 4 && index === 1) ||
        (len >= 5 && index === 2),
      [`${prefixCls}-media-group-3`]:
        (len <= 3 && index === 0) ||
        (len === 4 && index === 2) ||
        (len === 5 && index === 3) ||
        (len >= 6 && index === 3),
      [`${prefixCls}-media-group-4`]:
        (len <= 3 && index === len - 1) ||
        (len === 4 && index === 3) ||
        (len === 5 && index === 4) ||
        (len >= 6 && index === 5),
    });
  };

  const renderMask = () => (
    <div className={`${prefixCls}-media-group-5`}>
      <MoreImageIcon />
      <span
        className={`${prefixCls}-media-group-6`}
      >{`+${items.length - maxVisible}`}</span>
    </div>
  );

  return (
    <>
      <div
        className={clsx(
          `${prefixCls}-media-group-7`,
          {
            [`${prefixCls}-media-group-8`]: mediaList.length === 1,
            [`${prefixCls}-media-group-9`]:
              mediaList.length === 2 || mediaList.length === 4,
            [`${prefixCls}-media-group-10`]:
              mediaList.length === 3 || mediaList.length >= 5,
          },
          className,
        )}
        style={style}
      >
        {mediaList.map((media, index) => {
          const mask =
            items.length > maxVisible && index === maxVisible - 1
              ? renderMask()
              : undefined;
          const alt = media.alt;
          const tip = previewTip?.[media.type];

          return (
            <Media
              key={index}
              wrapperClassName={clsx(
                { [`${prefixCls}-media-group-11`]: previewEnabled },
                mediaWrapperClassName,
                mediaList.length === 5 &&
                  index === 3 &&
                  `${prefixCls}-media-group-12`,
                getMediaClassNames(index),
                `${prefixCls}-media-group-13`,
              )}
              {...(mediaWrapperStyle
                ? { wrapperStyle: mediaWrapperStyle }
                : {})}
              className={clsx(
                `${prefixCls}-media-group-14`,
                {
                  [`${prefixCls}-media-group-15`]: mediaList.length === 1,
                  [`${prefixCls}-media-group-16`]: mediaList.length > 1,
                },
                mediaClassName,
              )}
              type={media.type}
              src={media.src}
              {...(alt !== undefined ? { alt } : {})}
              {...(mask ? { mask } : {})}
              {...(tip !== undefined ? { previewTip: tip } : {})}
              onClick={() => {
                if (previewEnabled) {
                  setInitialIndex(index);
                  setPreviewVisible(true);
                }
              }}
            />
          );
        })}
      </div>
      <MediaPreview
        items={items}
        initialIndex={initialIndex}
        visible={previewVisible}
        onClose={() => setPreviewVisible(false)}
      />
    </>
  );
};

export default MediaGroup;
