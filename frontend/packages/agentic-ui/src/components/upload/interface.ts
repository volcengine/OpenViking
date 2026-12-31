/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { HTMLAttributes, MouseEvent, ReactNode } from "react";

export type FileResponse = { url?: string; size?: number } & Record<
  string,
  any
>;

export enum UploadStatus {
  Init = "init",
  Uploading = "uploading",
  Done = "done",
  Error = "error",
}

export type UploadItem = {
  uid: string;
  status?: UploadStatus;
  originFile?: File;
  percent?: number;
  response?: FileResponse;
  url?: string;
  children?: ReactNode;
  /** 文件名 */
  name?: string;
  /** 文件 MIME 类型；未传时 FileList 会尝试从 url/name 推断，无法推断的媒体文件建议传 image/* / video/* / audio/*。 */
  type?: string;
  label?: string;
  /** 额外信息 */
  extra?: Record<string, any>;
} & Record<string, any>;

export interface UploaderRequestOptions {
  /** 当前上传文件 */
  file: File;
  /** 更新当前文件的上传进度 。percent: 当前上传进度百分比 */
  onProgress: (percent: number, event?: ProgressEvent) => void;
  /** 上传成功后，调用onSuccess方法，传入的response参数将会附加到当前上传文件的reponse字段上 */
  onSuccess: (response?: FileResponse) => void;
  /** 上传失败后，调用onError方法，传入的 response 参数将会附加到当前上传文件的response字段 */
  onError: (response?: FileResponse) => void;
}

export interface UploaderRequestReturn {
  [key: string]: any;
  abort?: () => void;
}

export type RenderListOps = {
  reuploadFile: (file: UploadItem) => void;
  removeFile: (file: UploadItem) => void;
  abortFile: (file: UploadItem) => void;
};

export interface UploadProps {
  accept?: string | { type: string; strict?: boolean };
  fileList?: UploadItem[];
  defaultFileList?: UploadItem[];
  onChange?: (fileList: UploadItem[]) => void;
  /** 默认文件列表的卡片尺寸。 */
  fileItemSize?: number;
  /** 默认文件列表的展示形态。 */
  fileListDisplayMode?: "auto" | "media" | "file";
  /** 默认文件列表是否展示标签。 */
  showFileLabel?: boolean;
  beforeUpload?: (
    file: File,
    ctx: {
      allFiles: File[];
      acceptedFiles: File[];
      fileList: UploadItem[];
    },
  ) => boolean | Promise<boolean>;
  customRequest?: (
    options: UploaderRequestOptions,
  ) => UploaderRequestReturn | void;
  renderUploadList?: (
    fileList: UploadItem[],
    renderListOps: RenderListOps,
  ) => ReactNode;
  /** 文件卡片点击回调；业务可在回调内判断是否需要打开自定义预览。 */
  onPreview?: (file: UploadItem, event: MouseEvent<HTMLElement>) => void;
  /** 默认预览浮层显隐变化时触发。 */
  onPreviewVisibleChange?: (file: UploadItem, visible: boolean) => void;
  /** 是否禁用文件卡片的默认预览能力 */
  previewDisabled?: boolean;
  render?: (component: {
    fileList: UploadItem[];
    fileListNode: ReactNode;
    triggerNode: ReactNode;
    isDraggingForBg: boolean;
    wrapperProps: HTMLAttributes<HTMLDivElement>;
  }) => ReactNode;
  disabled?: boolean;
  tips?: string;
  multiple?: boolean;
  autoUpload?: boolean;
  onProgress?: (
    file: UploadItem,
    params: { percent: number; e?: ProgressEvent; fileList: UploadItem[] },
  ) => void;
  onError?: (
    file: UploadItem,
    params: { response?: FileResponse; fileList: UploadItem[] },
  ) => void;
  /**
   * 可以进行转码
   * @param file
   * @param response
   * @returns
   */
  onSuccess?: (
    file: UploadItem,
    params: {
      response?: FileResponse;
      fileList: UploadItem[];
    },
  ) => Promise<UploadItem | void> | void;
  onReupload?: (file: UploadItem) => void;
  onRemove?: (
    file: UploadItem,
    params: { fileList: UploadItem[] },
  ) => Promise<boolean> | boolean;
  /** 是否成功时将特殊格式自动转换成可预览的图片格式 */
  autoConvert?: boolean;
  /** 是否开启拖拽排序 */
  dragAndDropEnabled?: boolean;
  limit?: number;
  onExceedLimit?: (file: File, fileList: UploadItem[]) => void;
  style?: React.CSSProperties;
}

export interface UploaderProps {
  triggerNode?: ReactNode;
  disabled?: boolean;
  /** 提示 */
  tips?: UploadProps["tips"];
  accept?: UploadProps["accept"];
  multiple?: UploadProps["multiple"];
  fileList: UploadItem[];
  addFiles?: (
    files: UploadItem[],
    option?: {
      beforeInsertUid?: string;
    },
  ) => void;
  beforeUpload?: UploadProps["beforeUpload"];
  autoUpload?: UploadProps["autoUpload"];
  customRequest?: UploadProps["customRequest"];
  updateFileStatus?: (uploadItem: UploadItem) => void;
  onProgress?: UploadProps["onProgress"];
  onError?: UploadProps["onError"];
  onSuccess?: UploadProps["onSuccess"];
  /** 是否自动转换可预览的图片 */
  autoConvert?: UploadProps["autoConvert"];
  limit?: UploadProps["limit"];
  onExceedLimit?: UploadProps["onExceedLimit"];
  style?: UploadProps["style"];
}

export type UploaderRef = {
  submitUpload: (file: UploadItem) => void;
  uploadFiles: (
    files: File[],
    option?: {
      /**
       * 插入到哪个媒体前面，不传默认末尾添加
       */
      beforeInsertUid?: string;
    },
  ) => void;
  /** 中止文件上传 */
  abort: (file: UploadItem) => void;
  reupload: (file: UploadItem) => void;
  deleteReq: (file: UploadItem) => void;
  triggerUpload: () => void;
};

export type UploadInstance = UploaderRef & {
  /** 手动上传时，调用该方法，开始上传。不传参数时，会默认上传全部init状态的文件 */
  submit: (upload?: UploadItem) => void;
  /** 获取当前上传文件列表 */
  getFileList: () => UploadItem[];
  /** 删除文件 */
  removeFile: (file: UploadItem) => void;
};
