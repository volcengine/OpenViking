/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
/** biome-ignore-all lint/correctness/useExhaustiveDependencies: <explanation> */
import { useMemo } from "react";
import { UploadItem, UploadStatus } from "../../interface";
import {
  getTagType,
  isPreviewableUrl,
  PreviewVideoBlackList,
} from "../../../../utils/upload";

type UseFileTypeProps = {
  file: UploadItem;
};

type tagType = "image" | "video" | "audio" | "pdf" | "file";

const useFileType = (props: UseFileTypeProps) => {
  const { file } = props;
  const { type = "", url, response } = file;

  const { isImage, isVideo, isAudio, isMedia, isPdf } = useMemo(
    () => getTagType(file),
    [file],
  );

  const tagType = useMemo<tagType>(() => {
    if (isImage) {
      return "image";
    }
    if (isVideo) {
      return "video";
    }
    if (isAudio) {
      return "audio";
    }
    if (isPdf) {
      return "pdf";
    }
    return "file";
  }, [isImage, isVideo, isAudio, isMedia, isPdf]);

  const rawSrc = url || response?.Url || "";
  const displaySrc = isPreviewableUrl(rawSrc) ? rawSrc : "";

  const previewUnsupported = Boolean(
    type.includes("video") && PreviewVideoBlackList.includes(type),
  );
  const canPreview =
    file.status === UploadStatus.Done &&
    Boolean(displaySrc) &&
    !previewUnsupported &&
    isMedia;

  return {
    type,
    isImage,
    isVideo,
    isAudio,
    isMedia,
    tagType,
    displaySrc,
    canPreview,
    previewUnsupported,
  };
};

export default useFileType;
