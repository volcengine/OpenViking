/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import MediaIcon from "../../../../../rich-text-block/component/MediaIcon";
import useFileType from "../../../../hook/useFileType/useFileType";
import { UploadItem } from "../../../../interface";
import { cloneElement } from "react";

type FileIconProps = {
  file: UploadItem;
  className?: string;
  style?: React.CSSProperties;
};

const FileIcon = (props: FileIconProps) => {
  const { className, file, style } = props;
  const { tagType, displaySrc } = useFileType({ file });
  const { type } = file;
  function renderIconComponent() {
    switch (tagType) {
      case "image":
      case "video":
      case "audio":
      case "pdf":
      case "file":
        return <MediaIcon type={tagType} src={displaySrc} fileType={type} />;
      default:
        return null;
    }
  }

  const iconComponent = renderIconComponent();
  if (!iconComponent) {
    return null;
  }

  return cloneElement(iconComponent, { className, style });
};

export default FileIcon;
