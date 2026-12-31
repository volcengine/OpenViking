/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
/** biome-ignore-all lint/a11y/useMediaCaption: <explanation> */
/** biome-ignore-all lint/complexity/noUselessFragments: <explanation> */
import { FC } from "react";

import { EFileItemType, FileItemProps } from "./types";

import MediaItem from "./MediaItem";
import MediaAndFileItem from "./MediaAndFileItem";
import useFileType from "../../../hook/useFileType/useFileType";
import { Popover } from "@arco-design/web-react";
import Preview from "../../../../preview";
import { useT } from "../../../../../i18n";

const FileItem: FC<FileItemProps> = (props) => {
  const t = useT("upload");
  const {
    mode = EFileItemType.Media,
    file,
    previewDisabled,
    onPreview,
    onPreviewVisibleChange,
    ...rest
  } = props;
  const { previewUnsupported, canPreview, displaySrc } = useFileType({
    file,
  });
  const { label } = file;
  function renderContent() {
    const _props = {
      ...rest,
      file,
    };

    if (mode === EFileItemType.Media) {
      return <MediaItem {..._props}></MediaItem>;
    }
    return <MediaAndFileItem {..._props}></MediaAndFileItem>;
  }

  return (
    <Popover content={t("previewUnsupported")} disabled={!previewUnsupported}>
      <div onClick={(event) => onPreview?.(file, event)}>
        <Preview
          disabled={previewDisabled || !canPreview}
          type={file.type || "image"}
          src={displaySrc}
          label={label}
          onVisibleChange={(visible) => onPreviewVisibleChange?.(file, visible)}
        >
          <div>{renderContent()}</div>
        </Preview>
      </div>
    </Popover>
  );
};

export default FileItem;
