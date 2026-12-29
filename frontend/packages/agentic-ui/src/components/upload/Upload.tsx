/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

/* eslint-disable @typescript-eslint/no-explicit-any */
/** biome-ignore-all lint/complexity/useOptionalChain: <explanation> */
/* eslint-disable @typescript-eslint/no-unused-expressions */
import type { Ref } from "react";
import {
  UploaderRef,
  UploadInstance,
  UploadItem,
  UploadProps,
  UploadStatus,
} from "./interface";
import { PropsWithChildren, useImperativeHandle, useRef } from "react";
import Uploader from "./component/uploader";
import useFileList from "./hook/useFileList";
import SelectFileBtn from "./component/uploader/SelectFileBtn";
import useDefaultRender from "./hook/useDefaultRender";
import FileList from "./component/FileList";
import DropWrapper, { DropOverlay, useFileDrop } from "./component/DropWrapper";

const Upload = ({
  ref,
  ...props
}: PropsWithChildren<UploadProps> & { ref?: Ref<UploadInstance> }) => {
  const {
    render,
    renderUploadList,
    children,
    accept,
    fileItemSize,
    fileListDisplayMode,
    showFileLabel,
    disabled,
    tips,
    multiple = true,
    onRemove,
    onReupload,
    onError,
    onProgress,
    onSuccess,
    customRequest,
    beforeUpload,
    autoUpload = true,
    autoConvert = true,
    dragAndDropEnabled = true,
    limit,
    onExceedLimit,
    onPreview,
    onPreviewVisibleChange,
    previewDisabled,
    style,
  } = props;

  const { fileList, addFiles, updateFileStatus, updateFileList, removeFiles } =
    useFileList(props);
  const uploaderRef = useRef<UploaderRef>(null);

  const triggerNode = (
    <Uploader
      ref={uploaderRef}
      accept={accept}
      tips={tips}
      disabled={disabled}
      triggerNode={children}
      multiple={multiple}
      fileList={fileList}
      addFiles={addFiles}
      updateFileStatus={updateFileStatus}
      autoUpload={autoUpload}
      onProgress={onProgress}
      onError={onError}
      onSuccess={onSuccess}
      customRequest={customRequest}
      beforeUpload={beforeUpload}
      autoConvert={autoConvert}
      limit={limit}
      onExceedLimit={onExceedLimit}
      style={style}
    ></Uploader>
  );

  // 重新上传
  const reuploadFile = (file: UploadItem) => {
    uploaderRef.current?.reupload(file);
    onReupload?.(file);
  };

  // 移除文件，如果正在上传，终止上传
  const removeFile = async (file: UploadItem) => {
    if (file) {
      if (typeof onRemove === "function") {
        const val = await onRemove(file, { fileList });
        if (!val) return;
      }
      //移除文件成功
      uploaderRef.current?.abort(file);
      removeFiles([file]);
    }
  };

  // 中止文件上传
  const abortFile = (file: UploadItem) => {
    if (file) {
      uploaderRef.current?.abort(file);
    }
  };

  const renderListOps = {
    reuploadFile,
    removeFile,
    abortFile,
  };

  const { defaultRenderUploadList, defaultRender, isDraggingForBg, wrapperProps } =
    useDefaultRender({
      fileList,
      fileItemSize,
      fileListDisplayMode,
      showFileLabel,
      onChange: updateFileList,
      uploaderRef,
      dragAndDropEnabled,
      onPreview,
      onPreviewVisibleChange,
      previewDisabled,
      renderListOps,
    });

  const uploadFileList = renderUploadList
    ? renderUploadList(fileList, renderListOps)
    : defaultRenderUploadList?.(fileList, renderListOps);

  const renderProps = {
    fileList,
    fileListNode: uploadFileList,
    triggerNode,
    isDraggingForBg,
    wrapperProps,
  };

  useImperativeHandle(ref, () => {
    return {
      ...uploaderRef.current,
      removeFile,
      submit: (upload?: UploadItem) => {
        let list: UploadItem[] = [];
        if (upload) {
          list = [upload];
        } else {
          list = fileList.filter((x) => x.status === UploadStatus.Init);
        }
        list.forEach((x) => {
          uploaderRef.current?.submitUpload(x);
        });
      },
      getFileList: () => fileList,
    } as UploadInstance;
  });

  const component = render ? render(renderProps) : defaultRender?.(renderProps);

  return component;
};

const UploadWithTools = Object.assign(Upload, {
  TriggerUploadButton: SelectFileBtn,
  FileList,
  DropWrapper,
  DropOverlay,
  useFileDrop,
});

export default UploadWithTools;

export { UploadWithTools as Upload };
