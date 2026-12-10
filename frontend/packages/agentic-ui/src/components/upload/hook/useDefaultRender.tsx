/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import {
  RenderListOps,
  UploaderRef,
  UploadItem,
  UploadProps,
} from "../interface";
import FileList from "../component/FileList";
import { HTMLAttributes, useEffect, useMemo } from "react";
import {
  getMediaTypeFromMime,
  inferMimeFromUrl,
  MediaType,
} from "../../../utils/upload";
import { useDragInsert } from "../component/Dnd";
import { getHtmlHintMime } from "../../../utils/drag";
import FileListWrapper from "../component/FileListWrapper";

type useDefaultRenderProps = {
  fileList: UploadItem[];
  fileItemSize?: number;
  fileListDisplayMode?: "auto" | "media" | "file";
  showFileLabel?: boolean;
  onChange?: (fileList: UploadItem[]) => void;
  dragAndDropEnabled?: boolean;
  isDragging?: boolean;
  externalDragging?: boolean;
  externalOverId?: string;
  externalInsertPosition?: "before" | "after" | "over" | null;
  dragInsertContainerProps?: React.HTMLAttributes<HTMLDivElement>;
  onPreview?: UploadProps["onPreview"];
  onPreviewVisibleChange?: UploadProps["onPreviewVisibleChange"];
  previewDisabled?: boolean;
  // showDraggingBg?: boolean;
  uploaderRef?: React.RefObject<UploaderRef | null> | null;
  renderListOps: RenderListOps;
};

type useDefaultRenderRes = {
  defaultRender: UploadProps["render"];
  defaultRenderUploadList: UploadProps["renderUploadList"];
  isDraggingForBg: boolean;
  wrapperProps: HTMLAttributes<HTMLDivElement>;
};

const useDefaultRender = (
  props: useDefaultRenderProps,
): useDefaultRenderRes => {
  const {
    fileList,
    fileItemSize,
    fileListDisplayMode,
    showFileLabel,
    onChange,
    dragAndDropEnabled,
    isDragging: isDraggingProp,
    externalDragging: externalDraggingProp,
    externalOverId: externalOverIdProp,
    externalInsertPosition: externalInsertPositionProp,
    dragInsertContainerProps,
    onPreview,
    onPreviewVisibleChange,
    previewDisabled,
    uploaderRef,
    renderListOps,
  } = props;

  const sortableItems = useMemo(
    () => (fileList ?? []).flatMap((file) => (file.uid ? [file.uid] : [])),
    [fileList],
  );
  const getExternalDragMediaType = (dt: DataTransfer | null) => {
    if (!dt) {
      return undefined;
    }

    const htmlHint = getHtmlHintMime(dt);

    const fileTypes = Array.from(dt.files ?? [])
      .map((f) => getMediaTypeFromMime(f.type || htmlHint))
      .filter(Boolean) as MediaType[];

    if (fileTypes.length) {
      const uniq = Array.from(new Set(fileTypes));
      return uniq.length === 1 ? uniq[0] : undefined;
    }

    const urls: string[] = [];

    const uriList = dt.getData("text/uri-list");
    if (uriList) {
      for (const line of uriList.split(/\r?\n/)) {
        const t = line.trim();
        if (!t || t.startsWith("#")) {
          continue;
        }
        urls.push(t);
      }
    }

    const text = dt.getData("text/plain");
    if (text) {
      const t = text.trim();
      if (t.startsWith("http://") || t.startsWith("https://")) {
        urls.push(t);
      }
    }

    const html = dt.getData("text/html");
    if (html) {
      const m = html.match(/\s(?:src|href)="([^"]+)"/i);
      const u = m?.[1];
      if (u && (u.startsWith("http://") || u.startsWith("https://"))) {
        urls.push(u);
      }
    }

    const inferredTypes = urls
      .map((u) => {
        const mime = inferMimeFromUrl(u) || htmlHint;
        return mime ? getMediaTypeFromMime(mime) : undefined;
      })
      .filter(Boolean) as MediaType[];

    if (!inferredTypes.length) {
      return undefined;
    }

    const uniq = Array.from(new Set(inferredTypes));
    return uniq.length === 1 ? uniq[0] : undefined;
  };

  const {
    isDragging,
    setIsInternalDragging: setInternalDragging,
    isExternalDragging: internalExternalDragging,
    externalOverId: internalExternalOverUid,
    externalInsertPosition: internalExternalInsertPosition,
    resetExternal,
    getContainerProps,
  } = useDragInsert({
    ids: sortableItems,
    itemDataAttr: "data-uploader-uid",
    replaceWidth: 5,
    onReplaceOnDrop: (overId, dt) => {
      const overFile = (fileList ?? []).find((f) => f.uid === overId);
      const overType = overFile
        ? getMediaTypeFromMime(overFile.type)
        : undefined;
      const dragType = getExternalDragMediaType(dt);
      return Boolean(overType && dragType && overType === dragType);
    },
  });

  const externalDragEffectsEnabled = dragAndDropEnabled
    ? typeof isDraggingProp === "boolean"
      ? isDraggingProp === true
      : true
    : false;

  useEffect(() => {
    if (!externalDragEffectsEnabled) {
      resetExternal();
    }
  }, [externalDragEffectsEnabled, resetExternal]);

  const externalDragging = externalDragEffectsEnabled
    ? typeof externalDraggingProp === "boolean"
      ? externalDraggingProp
      : internalExternalDragging
    : false;

  const externalOverUid = externalDragEffectsEnabled
    ? typeof externalOverIdProp === "string" || externalOverIdProp === null
      ? externalOverIdProp
      : internalExternalOverUid
    : null;

  const externalInsertPosition = externalDragEffectsEnabled
    ? typeof externalInsertPositionProp === "string" ||
      externalInsertPositionProp === null
      ? externalInsertPositionProp
      : internalExternalInsertPosition
    : null;

  const isDraggingForBg = Boolean(
    dragAndDropEnabled && (Boolean(isDraggingProp) || isDragging),
  );
  async function insertExternalItems(params: any) {
    const { files, insertIndex, overId, position } = params;
    let beforeInsertUid;
    if (position === "before") {
      beforeInsertUid = overId;
    } else if (position === "after") {
      beforeInsertUid = fileList[insertIndex]?.uid;
    } else if (position === "over") {
      //替换当前文件
      beforeInsertUid = fileList[insertIndex + 1]?.uid;
      await renderListOps.removeFile(fileList[insertIndex]);
    }
    uploaderRef?.current?.uploadFiles(files, {
      beforeInsertUid: beforeInsertUid || "",
    });
  }

  const wrapperProps = {
    ...(dragAndDropEnabled
      ? (dragInsertContainerProps ??
        getContainerProps({
          onExternalDrop: ({
            files,
            dataTransfer,
            insertIndex,
            overId,
            position,
          }) => {
            insertExternalItems({
              files,
              dataTransfer,
              insertIndex,
              overId,
              position,
            });
          },
        }))
      : {}),
  };

  return {
    isDraggingForBg,
    wrapperProps,
    defaultRenderUploadList: () => (
      <FileList
        {...(renderListOps ?? {})}
        fileList={fileList}
        itemSize={fileItemSize}
        displayMode={fileListDisplayMode}
        showFileLabel={showFileLabel}
        onChange={onChange}
        dragAndDropEnabled={dragAndDropEnabled}
        externalDragging={externalDragging}
        externalOverUid={externalOverUid}
        externalInsertPosition={externalInsertPosition}
        onDragStateChange={setInternalDragging}
        onPreview={onPreview}
        onPreviewVisibleChange={onPreviewVisibleChange}
        previewDisabled={previewDisabled}
      />
    ),
    defaultRender: (component) => {
      const { fileListNode, triggerNode, isDraggingForBg, wrapperProps } =
        component;
      return (
        <FileListWrapper
          isDraggingForBg={isDraggingForBg}
          wrapperProps={wrapperProps}
        >
          {triggerNode}
          {fileListNode}
        </FileListWrapper>
      );
    },
  };
};

export default useDefaultRender;
