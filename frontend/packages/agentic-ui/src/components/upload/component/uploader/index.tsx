/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import type { Ref } from "react";
import { useConfig } from "../../../config-provider";
/* eslint-disable @typescript-eslint/no-explicit-any */

import { ChangeEvent, useImperativeHandle, useRef, useState } from "react";
import { Popover } from "@arco-design/web-react";
import SelectFileBtn from "./SelectFileBtn";
import { UploaderProps, UploaderRef, UploadItem, UploadStatus } from "../../interface";
import { generateUID } from "../../../../utils";
import { getMediaTypeFromMime, isAcceptFile, isFile } from "../../../../utils/upload";
import {
  resolveDisplaySrcFromFile,
  shouldConvertByFile,
} from "../../../preview/component/ImageViewer/useSpecialImageTranscode";
import { isObject } from "lodash-es";
import { useT } from "../../../../i18n";

const Uploader = ({ ref, ...props }: UploaderProps & { ref?: Ref<UploaderRef> }) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("upload");

  const t = useT("upload");
  const {
    triggerNode,
    disabled,
    tips,
    accept,
    multiple,
    fileList,
    addFiles,
    beforeUpload,
    autoUpload = true,
    customRequest,
    updateFileStatus,
    onProgress: onPropsProgress,
    onError: onPropsError,
    onSuccess: onPropsSuccess,
    autoConvert,
    limit,
    onExceedLimit,
    style,
  } = props;
  const [inputKey, setInputKey] = useState(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const uploadRequestsRef = useRef<Record<string, any>>({});
  const fileListRef = useRef(fileList);
  fileListRef.current = fileList;

  function getTargetFile(uploadItem: UploadItem) {
    return fileListRef.current.find((item) => item.uid === uploadItem.uid);
  }

  // function revokeIfBlob(url?: string) {
  //   if (!url || !url.startsWith('blob:')) {
  //     return;
  //   }
  //   try {
  //     URL.revokeObjectURL(url);
  //   } catch (e) {
  //     console.error('revokeObjectURL error', e);
  //   }
  // }

  function deleteReq(uploadItem: UploadItem) {
    // 测试先不调用;
    // revokeIfBlob(uploadItem.url);
    delete uploadRequestsRef.current[uploadItem.uid];
  }

  async function doUpload(uploadItem: UploadItem) {
    if (!uploadItem.originFile) {
      return;
    }
    uploadItem = {
      ...uploadItem,
      status: UploadStatus.Uploading,
    };
    const onProgress = (percent: number, event?: ProgressEvent) => {
      const targetFile = getTargetFile(uploadItem);
      if (targetFile) {
        const newTargetFile = {
          ...targetFile,
          status: UploadStatus.Uploading,
          percent,
        };
        updateFileStatus?.(newTargetFile);
        onPropsProgress?.(newTargetFile, {
          percent,
          e: event,
          fileList,
        });
      }
    };
    const onSuccess = async (response?: Record<string, any>) => {
      const targetFile = getTargetFile(uploadItem);
      const { type, originFile } = uploadItem;
      if (targetFile && originFile) {
        const mediaType = getMediaTypeFromMime(type);
        const needConvert =
          autoConvert &&
          mediaType === "image" &&
          Boolean(originFile) &&
          shouldConvertByFile(originFile);
        const newTargetFile = {
          ...targetFile,
          status: UploadStatus.Done,
          percent: 100,
          ...(response !== undefined ? { response } : {}),
        };

        if (needConvert) {
          const convertedUrl = await resolveDisplaySrcFromFile(
            originFile,
            response?.url ?? newTargetFile.url,
          );
          newTargetFile.url = convertedUrl;
        }
        const successUploadItem =
          (await onPropsSuccess?.(newTargetFile, {
            response,
            fileList,
          })) ?? newTargetFile;
        updateFileStatus?.(successUploadItem);
      }
      deleteReq(uploadItem);
    };
    const onError = (response?: Record<string, any>) => {
      const targetFile = getTargetFile(uploadItem);

      if (targetFile) {
        const newTargetFile = {
          ...targetFile,
          status: UploadStatus.Error,
          ...(response !== undefined ? { response } : {}),
        };
        updateFileStatus?.(newTargetFile);
        onPropsError?.(newTargetFile, {
          response,
          fileList,
        });
      }
      deleteReq(uploadItem);
    };
    const options = {
      onProgress,
      onSuccess,
      onError,
      file: uploadItem.originFile!,
    };

    // 更新上传状态
    updateFileStatus?.(uploadItem);

    const request = customRequest?.(options);

    uploadRequestsRef.current[uploadItem.uid] = request;
    return await request;
  }

  /** 选择文件后的回调 */
  async function handleInputChange(e: ChangeEvent<HTMLInputElement, HTMLInputElement>) {
    const inputEl = e.target;
    const { files } = inputEl;
    if (!files?.length) {
      inputEl.value = "";
      return;
    }
    await uploadFiles(Array.from(files));
    inputEl.value = "";
  }

  async function uploadFiles(
    files: File[],
    option?: {
      beforeInsertUid?: string;
    },
  ) {
    const allFiles = Array.from(files);
    const acceptedFiles: File[] = [];
    const ctx = { allFiles, acceptedFiles, fileList };

    const newFiles: File[] = [];

    for (const file of allFiles) {
      const exceedLimit = limit && limit < fileList.length + 1;
      if (exceedLimit) {
        onExceedLimit?.(file, fileList);
        return;
      }

      if (!isAcceptFile(file, accept)) {
        continue;
      }

      const customFile = (await beforeUpload?.(file, ctx)) ?? true;
      if (!customFile) {
        continue;
      }
      const newFile = isFile(customFile) ? customFile : file;
      acceptedFiles.push(newFile);

      newFiles.push(newFile);
      const upload: UploadItem = {
        uid: generateUID(),
        originFile: newFile,
        type: newFile.type,
        percent: 0,
        url: URL.createObjectURL(newFile),
        status: UploadStatus.Init,
        name: newFile.name,
      };

      addFiles?.([upload], option);

      if (autoUpload) {
        /**
         * 需要setTimeout，否则一次上传较多文件时，可能出现第i个文件和第i+1个文件同时更新上传列表中的状态，
         * 状态被相互覆盖的情况。
         */
        setTimeout(() => {
          doUpload(upload);
        }, 0);
      }
    }

    if (newFiles.length > 0) {
      // iOS 微信 / WebKit：第二次选择不触发 change 的兼容。每次成功选择后重挂载 input。
      setInputKey((k) => k + 1);
    }
  }

  function submitUpload(file: UploadItem) {
    doUpload(file);
  }

  function abort(file: UploadItem) {
    const req = uploadRequestsRef.current[file.uid];
    if (req) {
      req.abort?.();
      updateFileStatus?.({
        ...file,
        status: UploadStatus.Error,
      });
      deleteReq(file);
    }
  }

  // 重新上传 。提供 ref 调用
  function reupload(file: UploadItem) {
    doUpload({
      ...file,
      percent: 0,
    });
  }
  function triggerUpload() {
    if (disabled) {
      return;
    }
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
      fileInputRef.current.click();
    }
  }
  useImperativeHandle(ref, () => {
    return {
      submitUpload,
      uploadFiles,
      abort,
      reupload,
      deleteReq,
      triggerUpload,
    } as UploaderRef;
  });

  return (
    <>
      <input
        key={inputKey}
        ref={fileInputRef}
        className={`${prefixCls}-component-uploader-index-1`}
        type="file"
        accept={isObject(accept) ? accept?.type : accept}
        multiple={multiple}
        onChange={handleInputChange}
      />
      <Popover disabled={!tips} content={tips ?? ""}>
        <div
          className={`${prefixCls}-component-uploader-index-2`}
          onClick={() => {
            triggerUpload();
          }}
          style={style}
        >
          {triggerNode ?? (
            <SelectFileBtn
              className={agenticConfig.getPrefixCls(
                "upload-component-uploader-index-appearance-1",
              )}
              disabled={disabled}
            >
              {t("uploadButtonLabel")}
            </SelectFileBtn>
          )}
        </div>
      </Popover>
    </>
  );
};

export default Uploader;
