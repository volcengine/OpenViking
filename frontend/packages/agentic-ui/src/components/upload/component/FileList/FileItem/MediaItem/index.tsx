/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
/** biome-ignore-all lint/a11y/useMediaCaption: 上传预览仅展示本地媒体内容，不承担媒体播放功能 */
"use client";

import { useConfig } from "../../../../../config-provider";
import { FC } from "react";

import { Progress } from "@arco-design/web-react";
import { IconCloseCircle } from "@arco-design/web-react/icon/index.js";
import { ReactComponent as IconClose } from "../../../../../../assets/richText/close.svg";

import classNames from "clsx";

import { FileItemContentProps } from "../types";

import { UploadStatus } from "../../../../interface";
import FileIcon from "../FileIcon";

const MediaItem: FC<FileItemContentProps> = ({
  className,
  style,
  itemSize = 60,
  file,
  label,
  disableRemove,
  onRemove,
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("upload");

  function renderContent() {
    return (
      <FileIcon
        file={file}
        className={classNames(
          {
            [`${prefixCls}-file-list-file-item-media-item--show-label-icon`]:
              label,
          },
          `${prefixCls}-file-list-file-item-media-item--file-icon`,
        )}
      />
    );
  }

  const canDisplay =
    file.status && ![UploadStatus.Uploading].includes(file.status);

  return (
    <div
      className={classNames(
        "group",
        `${prefixCls}-file-list-file-item-media-item--file-item`,
        className,
      )}
      style={{ width: itemSize, height: itemSize, ...style }}
    >
      <div
        className={classNames(
          `${prefixCls}-component-file-list-file-item-media-item-index-1`,
          `${prefixCls}-component-file-list-file-item-media-item-index-2`,
          `${prefixCls}-file-list-file-item-media-item--file-item-content`,
        )}
      >
        {canDisplay && renderContent()}
        {file.status === UploadStatus.Uploading && (
          <div
            className={classNames(
              `${prefixCls}-component-file-list-file-item-media-item-index-3`,
              `${prefixCls}-component-file-list-file-item-media-item-index-4`,
            )}
          >
            <Progress
              className={`${prefixCls}-component-file-list-file-item-media-item-index-5`}
              width={Math.floor(itemSize / 2)}
              percent={file.percent || 0}
              showText
              animation
              type="circle"
              strokeWidth={3}
              color="var(--color-white)"
              trailColor="var(--color-border-4)"
              formatText={(percent) => (
                <span
                  className={`${prefixCls}-component-file-list-file-item-media-item-index-6`}
                >{`${percent}%`}</span>
              )}
            />
          </div>
        )}
        {file.status === UploadStatus.Error && (
          <div
            className={classNames(
              `${prefixCls}-component-file-list-file-item-media-item-index-7`,
              `${prefixCls}-component-file-list-file-item-media-item-index-8`,
            )}
          >
            <IconCloseCircle
              className={`${prefixCls}-component-file-list-file-item-media-item-index-9`}
            />
          </div>
        )}
        {label ? (
          <div
            className={`${prefixCls}-component-file-list-file-item-media-item-index-10`}
          >
            {label}
          </div>
        ) : null}
      </div>
      {!disableRemove && (
        <IconClose
          className={`${prefixCls}-file-list-file-item-media-item--close-icon`}
          onClick={(event) => {
            event.stopPropagation();
            onRemove?.();
          }}
        ></IconClose>
      )}
    </div>
  );
};

export default MediaItem;
