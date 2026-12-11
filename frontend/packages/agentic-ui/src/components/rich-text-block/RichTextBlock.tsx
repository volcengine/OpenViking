/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";
import { useConfig } from "../config-provider";

import cx from "clsx";

import MediaTag from "./component/MediaTag";

import { ERichTextType } from "./rich-text";
import { inferMimeFromUrl, isPreviewableUrl } from "../../utils/upload";
import type { MediaTagRichTextProps } from "./interface";

import Preview from "../preview";

const MediaTagRichText = (props: MediaTagRichTextProps) => {
  const agenticConfig = useConfig();

  const {
    className,
    style,
    value,
    mediaTagProps,
    components = {},
    getPreviewProps,
  } = props;

  return (
    <span
      className={cx(agenticConfig.getPrefixCls("mediaTagBlock"), className)}
      style={style}
    >
      {(value ?? []).map((item, index) => {
        if (!item) {
          return null;
        }

        const customRender = components[item.type];
        if (customRender) {
          return customRender(item, index);
        }

        if (item.type === ERichTextType.TEXT) {
          return <span key={`text-${index}`}>{item.text}</span>;
        }

        if (item.type === ERichTextType.MediaTag) {
          const rawSrc = item.attrs?.src;
          const src = isPreviewableUrl(rawSrc) ? rawSrc : undefined;
          const label = item.attrs?.label;
          const fileType = inferMimeFromUrl(src);
          const previewUnsupported = ["video/avi"].includes(fileType || "");
          return (
            <Preview
              key={`media-${index}`}
              // 上传组件的声音类型定义了audio，富文本插件定义了voice，这里得转换一下
              type={item.attrs?.tagType}
              {...(src ? { src } : {})}
              {...(label ? { label } : {})}
              trigger={"hover"}
              disabled={!src || previewUnsupported}
              enableDrag
              {...getPreviewProps?.(item, index)}
            >
              <span
                key={`media-${index}`}
                className={agenticConfig.getPrefixCls(
                  "rich-text-block-rich-text-block-1",
                )}
              >
                <MediaTag
                  label={label ?? ""}
                  tagType={item.attrs?.tagType}
                  src={src}
                  {...mediaTagProps?.(item, index)}
                />
              </span>
            </Preview>
          );
        }

        if (item.type === ERichTextType.HARD_BREAK) {
          return <br key={`break-${index}`} />;
        }

        return null;
      })}
    </span>
  );
};

export default MediaTagRichText;

export { MediaTagRichText as RichTextBlock };
export type { MediaTagRichTextProps as RichTextBlockProps } from "./interface";
