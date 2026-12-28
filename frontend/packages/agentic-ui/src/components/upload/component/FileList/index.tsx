/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../config-provider";
/* eslint-disable @typescript-eslint/no-explicit-any */
import { UploadItem, UploadStatus } from "../../interface";
import classNames from "clsx";

import FileItem from "./FileItem";
import { FileListProps } from "./interface";
import { activeCenterWithin, Sortable } from "../Dnd";
import { CSSProperties, useMemo } from "react";
import { getTagType } from "../../../../utils/upload";
import { EFileItemType } from "./FileItem/types";

const FileList = (props: FileListProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("upload");

  const {
    fileList,
    removeFile,
    itemSize,
    showFileLabel = true,
    displayMode = "auto",
    readonly = false,
    onChange,
    externalDragging,
    externalOverUid,
    externalInsertPosition,
    onDragStateChange,
    onPreview,
    onPreviewVisibleChange,
    dragAndDropEnabled = true,
    previewDisabled = false,
  } = props;
  const effectiveDragAndDropEnabled = !readonly && dragAndDropEnabled;
  const getIndicatorClass = (position?: "before" | "after" | "over" | null) => {
    switch (position) {
      case "before":
        return `${prefixCls}-file-list--indicator-before`;
      case "after":
        return `${prefixCls}-file-list--indicator-after`;
      case "over":
        return `${prefixCls}-file-list--indicator-over`;
      default:
        return undefined;
    }
  };

  const fileItemMode = useMemo(() => {
    if (displayMode === "media") {
      return EFileItemType.Media;
    }
    if (displayMode === "file") {
      return EFileItemType.File;
    }

    const allMedia = fileList.every((item) => {
      const { isMedia } = getTagType(item);
      return isMedia;
    });

    return allMedia ? EFileItemType.Media : EFileItemType.File;
  }, [displayMode, fileList]);

  const renderFileItem = (options: {
    file: UploadItem;
    index?: number;
    ref?: React.Ref<HTMLLIElement>;
    style?: React.CSSProperties;
    wrapperStyle?: React.CSSProperties;
    disabled?: boolean;
    color?: string | null;
    dragOverlay?: boolean;
    sorting?: boolean;
    dragging?: boolean;
    transition?: string | null;
    transform?: {
      x: number;
      y: number;
      scaleX: number;
      scaleY: number;
    } | null;
    listeners?: Record<string, any>;
    insertPosition?: "before" | "after" | "over" | null;
  }) => {
    const {
      file,
      index,
      ref,
      style,
      wrapperStyle,
      disabled,
      color,
      dragOverlay,
      sorting,
      dragging,
      transition,
      transform,
      listeners,
      insertPosition,
    } = options;

    const { uid, label } = file;
    const canShowLabel =
      Boolean(showFileLabel) &&
      (file.status === UploadStatus.Done || typeof file.status === "undefined");

    let indicatorClass: string | undefined;
    let translateStyle: React.CSSProperties | undefined;

    if (effectiveDragAndDropEnabled) {
      translateStyle = dragOverlay
        ? ({
            "--translate-x": transform
              ? `${Math.round(transform.x)}px`
              : undefined,
            "--translate-y": transform
              ? `${Math.round(transform.y)}px`
              : undefined,
            "--scale-x": transform?.scaleX ? `${transform.scaleX}` : undefined,
            "--scale-y": transform?.scaleY ? `${transform.scaleY}` : undefined,
          } as React.CSSProperties)
        : undefined;

      const showInternalIndicator =
        !dragOverlay && Boolean(insertPosition) && !dragging;
      const internalIndicatorClass = showInternalIndicator
        ? getIndicatorClass(insertPosition)
        : undefined;

      const showExternalIndicator =
        !dragOverlay &&
        externalDragging &&
        !dragging &&
        externalOverUid === uid &&
        Boolean(externalInsertPosition);
      const externalIndicatorClass = showExternalIndicator
        ? getIndicatorClass(externalInsertPosition)
        : undefined;

      indicatorClass = internalIndicatorClass ?? externalIndicatorClass;
    }

    const liProps = effectiveDragAndDropEnabled
      ? {
          ref,
          "data-uploader-uid": uid,
          style: {
            ...wrapperStyle,
            transition:
              [transition, wrapperStyle?.transition]
                .filter(Boolean)
                .join(", ") || undefined,
            ...translateStyle,
            "--index": index,
          } as CSSProperties,
        }
      : {
          draggable: false,
          onDragStartCapture: (e: React.DragEvent) => {
            e.preventDefault();
          },
        };

    const divProps = effectiveDragAndDropEnabled
      ? {
          style,
          "data-cypress": "draggable-item",
          tabIndex: 0,
          ...listeners,
        }
      : {
          draggable: false,
          onDragStartCapture: (e: React.DragEvent) => {
            e.preventDefault();
          },
        };

    return (
      <li
        key={uid}
        className={classNames(
          `${prefixCls}-file-list--wrapper`,
          {
            ...(effectiveDragAndDropEnabled
              ? {
                  [`${prefixCls}-sorting`]: sorting,
                  [`${prefixCls}-file-list--drag-overlay`]: dragOverlay,
                }
              : {}),
          },
          indicatorClass,
        )}
        {...liProps}
      >
        <div
          className={classNames(`${prefixCls}-file-list--item`, {
            ...(effectiveDragAndDropEnabled
              ? {
                  [`${prefixCls}-file-list--dragging`]: dragging,
                  [`${prefixCls}-file-list--drag-overlay`]: dragOverlay,
                  [`${prefixCls}-file-list--disabled`]: disabled,
                  [`${prefixCls}-file-list--color`]: color,
                }
              : {
                  [`${prefixCls}-file-list--not-draggable`]: true,
                }),
          })}
          {...divProps}
        >
          <FileItem
            previewDisabled={previewDisabled}
            file={file}
            itemSize={itemSize}
            mode={fileItemMode}
            label={canShowLabel ? label : undefined}
            onPreview={onPreview}
            onPreviewVisibleChange={onPreviewVisibleChange}
            disableRemove={readonly}
            onRemove={() => {
              if (!readonly) {
                removeFile(file);
              }
            }}
          />
        </div>
      </li>
    );
  };

  // 是否开启拖拽排序
  const fileItemList = (
    <ul className={`${prefixCls}-component-file-list-index-1`}>
      {fileList.map((file, index) => renderFileItem({ file, index }))}
    </ul>
  );
  const sortableItems = useMemo(
    () => (fileList ?? []).flatMap((file) => (file.uid ? [file.uid] : [])),
    [fileList],
  );

  const fileByUid = useMemo(
    () =>
      new Map<string, UploadItem>(
        (fileList ?? []).flatMap((file) =>
          file.uid ? [[file.uid, file]] : [],
        ),
      ),
    [fileList],
  );

  const renderSortableList = () => {
    if (!fileList?.length) {
      return null;
    }

    return (
      <Sortable
        useDragOverlay
        activationConstraint={{ distance: 8 }}
        onDragStateChange={onDragStateChange}
        collisionDetection={activeCenterWithin}
        items={sortableItems}
        onItemsChange={(nextIds) => {
          const nextFileList: UploadItem[] = [];
          for (const id of nextIds) {
            const file = fileByUid.get(String(id));
            if (file) {
              nextFileList.push(file);
            }
          }
          onChange?.(nextFileList);
        }}
        renderItem={({
          ref,
          index,
          value,
          style,
          wrapperStyle,
          disabled,
          color,
          dragOverlay,
          sorting,
          dragging,
          transition,
          transform,
          listeners,
          insertPosition,
        }) => {
          if (!fileList?.length || typeof index !== "number") {
            return <></>;
          }

          const uid = String(value);
          const file = fileByUid.get(uid) ?? fileList[index];
          if (!file) {
            return <></>;
          }

          return renderFileItem({
            file,
            index,
            ref,
            style,
            wrapperStyle,
            disabled,
            color,
            dragOverlay,
            sorting,
            dragging,
            transition,
            transform,
            listeners,
            insertPosition,
          }) as React.ReactElement;
        }}
      />
    );
  };

  return effectiveDragAndDropEnabled ? renderSortableList() : fileItemList;
};

export default FileList;
