/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../../../config-provider";

import cn from "clsx";
import { ReactComponent as IconClose } from "../../../../../../assets/richText/close.svg";
import useProcess from "../hook/useProcess";
import FileIcon from "../FileIcon";
import { EllipsisText } from "../../../../../ellipsis-text";
import { FileItemContentProps } from "../types";
import { formatFileSize, formatFileType } from "../../../../../../utils/upload";
import { useT } from "../../../../../../i18n";
import { useMemo } from "react";

const MediaAndFileItem = (props: FileItemContentProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("upload");

  const t = useT("upload");
  const { className, style, file, label, disableRemove, onRemove } = props;
  const { name, originFile, response } = file;
  const { isProcessing, processPercent } = useProcess(file);
  const size = useMemo(() => {
    const value = response?.size ?? originFile?.size;
    return formatFileSize(value);
  }, [response, originFile]);
  const fileType = useMemo(() => formatFileType(file), [file]);

  function renderIcon() {
    return (
      <FileIcon
        file={file}
        className={`${prefixCls}-file-list-file-item-media-and-file-item--icon`}
      />
    );
  }

  const renderContent = () => (
    <div
      className={cn(
        `${prefixCls}-file-list-file-item-media-and-file-item--wrapper`,
        className,
      )}
      style={
        {
          ...style,
          "--progress": `${processPercent}%`,
        } as React.CSSProperties
      }
    >
      {renderIcon()}
      <div
        className={`${prefixCls}-file-list-file-item-media-and-file-item--description`}
      >
        <EllipsisText
          className={`${prefixCls}-file-list-file-item-media-and-file-item--title`}
          text={label ?? name}
        />
        <div
          className={`${prefixCls}-file-list-file-item-media-and-file-item--extra`}
        >
          {isProcessing ? (
            <span>{t("uploadingProgress", { percent: processPercent })}</span>
          ) : (
            <>
              <span>{fileType}</span>
              <span>{size}</span>
            </>
          )}
        </div>
      </div>
      {!disableRemove && (
        <IconClose
          className={`${prefixCls}-file-list-file-item-media-and-file-item--close-icon`}
          onClick={(event) => {
            event.stopPropagation();
            onRemove?.();
          }}
        ></IconClose>
      )}
    </div>
  );

  return renderContent();
};

export default MediaAndFileItem;
