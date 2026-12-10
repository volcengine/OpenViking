/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
/* eslint-disable @typescript-eslint/no-explicit-any */

import { isArray, isObject } from "lodash-es";
import { UploadItem, UploadProps } from "../components/upload/interface";
import { convertHeicToJpeg } from "./heic";

/**
 * 判断 URL 是否可被浏览器渲染（http / https / data / blob），
 * 过滤 asset:// 等自定义协议占位 URL
 */
export const isPreviewableUrl = (url?: string | null): url is string => {
  if (!url) {
    return false;
  }
  return /^(https?|data|blob):/.test(url);
};

export const PreviewVideoBlackList = ["video/avi", "video/x-msvideo"];

/**
 * 从 URL 或文件名后缀推断 MIME，用于展示层兜底；精确类型仍应优先由上传源的 File.type 提供。
 */
export const inferMimeFromUrl = (url?: string | null) => {
  // 处理 null/undefined 情况，避免 split 报错
  const safeUrl = url ?? "";
  const beforeHash = safeUrl.split("#")[0] ?? "";
  const beforeQuery = beforeHash.split("?")[0] ?? "";
  const clean = beforeQuery.toLowerCase();
  const ext = clean.split(".").pop() || "";
  if (!ext) {
    return undefined;
  }

  const extToMime: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    webp: "image/webp",
    gif: "image/gif",
    bmp: "image/bmp",
    avif: "image/avif",

    mp4: "video/mp4",
    webm: "video/webm",
    mov: "video/quicktime",
    m4v: "video/x-m4v",
    avi: "video/avi",
    mkv: "video/x-matroska",
    mpg: "video/mpeg",
    mpeg: "video/mpeg",

    mp3: "audio/mp3",
    wav: "audio/wav",
    ogg: "audio/ogg",
    opus: "audio/opus",
    flac: "audio/flac",
    aac: "audio/aac",
    m4a: "audio/mp4",
    pcm: "audio/pcm",

    pdf: "application/pdf",
    doc: "application/msword",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xls: "application/vnd.ms-excel",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ppt: "application/vnd.ms-powerpoint",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    zip: "application/zip",
    rar: "application/x-rar-compressed",
    "7z": "application/x-7z-compressed",
    json: "application/json",
    txt: "text/plain",
    csv: "text/csv",
    html: "text/html",
    md: "text/markdown",
  };

  return extToMime[ext];
};

const opt = Object.prototype.toString;

export function isFile(obj: any): obj is File {
  return opt.call(obj) === "[object File]";
}
export type MediaType = "image" | "video" | "audio";

export function getMediaTypeFromMime(mime?: string): MediaType | undefined {
  if (!mime) {
    return undefined;
  }

  const normalized = mime.trim().toLowerCase();

  const topLevel = normalized.split("/")[0];
  if (topLevel && ["image", "video", "audio"].includes(topLevel)) {
    return topLevel as MediaType;
  }

  return undefined;
}

export async function covertNotPreviewableUrl(url: string) {
  try {
    const blob = await fetch(url).then((res) => res.blob());
    const fileName = (() => {
      try {
        const u = new URL(url);
        const name = u.pathname.split("/").pop() || "";
        return name || "image";
      } catch {
        return "image";
      }
    })();
    const file = new File([blob], fileName, { type: blob.type });
    const convertedUrl = await convertHeicToJpeg(file);
    return convertedUrl || url;
  } catch {
    console.error("covertNotPreviewableUrl error", url);
    return url;
  }
}

export function isAcceptFile(
  file: File,
  propsAccept?: UploadProps["accept"],
): boolean {
  const accept = isObject(propsAccept) ? propsAccept?.type : propsAccept;
  // 显示设置 strict=false，才是非严格模式，不走过滤逻辑
  const strict = !(isObject(propsAccept) && propsAccept.strict === false);
  if (strict && accept && file) {
    const accepts = isArray(accept)
      ? accept
      : accept
          .split(",")
          .map((x) => x.trim())
          .filter((x) => x);
    const fileExtension = (
      file.name.indexOf(".") > -1 ? `.${file.name.split(".").pop()}` : ""
    ).toLowerCase();
    return accepts.some((type) => {
      const typeText = type && type.toLowerCase();
      const fileType = (file.type || "").toLowerCase();
      const baseFileType = fileType.split("/")[0]; // audio/mpeg => audio;

      // `${baseFileType}/${fileExtension}` === typeText
      // filetype is audio/mpeg, but accept is audio/mp3, should return true
      if (
        typeText === fileType ||
        `${baseFileType}${fileExtension.replace(".", "/")}` === typeText
      ) {
        // 类似excel文件这种
        // 比如application/vnd.ms-excel和application/vnd.openxmlformats-officedocument.spreadsheetml.sheet
        // 本身就带有.字符的，不能走下面的.jpg等文件扩展名判断处理
        // 所以优先对比input的accept类型和文件对象的type值
        return true;
      }
      // */*,*  之类的所有类型
      if (/^\*(\/\*)?$/.test(typeText)) {
        return true;
      }
      if (/\/\*/.test(typeText)) {
        // image/* 这种通配的形式处理
        return fileType.replace(/\/.*$/, "") === typeText.replace(/\/.*$/, "");
      }
      if (/\..*/.test(typeText)) {
        // .jpg 等后缀名
        let suffixList = [typeText];
        // accept=".jpg", jpeg后缀类型同样可以上传，反之亦然
        if (typeText === ".jpg" || typeText === ".jpeg") {
          suffixList = [".jpg", ".jpeg"];
        }
        return suffixList.indexOf(fileExtension) > -1;
      }
      return false;
    });
  }
  return !!file;
}

export function formatFileSize(size?: number, fractionDigits = 2): string {
  if (size === undefined || size === null || Number.isNaN(size) || size < 0) {
    return "";
  }

  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let index = 0;
  let value = size;

  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index++;
  }

  const formatted =
    index === 0
      ? `${value}`
      : value.toFixed(fractionDigits).replace(/\.?0+$/, "");

  return `${formatted}${units[index]}`;
}

const MIME_TO_LABEL: Record<string, string> = {
  "image/jpeg": "JPG",
  "image/jpg": "JPG",
  "image/png": "PNG",
  "image/gif": "GIF",
  "image/webp": "WEBP",
  "image/bmp": "BMP",
  "image/avif": "AVIF",
  "image/svg+xml": "SVG",

  "video/mp4": "MP4",
  "video/webm": "WEBM",
  "video/quicktime": "MOV",
  "video/x-m4v": "M4V",
  "video/avi": "AVI",
  "video/x-msvideo": "AVI",
  "video/x-matroska": "MKV",
  "video/mpeg": "MPEG",

  "audio/mp3": "MP3",
  "audio/mpeg": "MP3",
  "audio/wav": "WAV",
  "audio/x-wav": "WAV",
  "audio/ogg": "OGG",
  "audio/opus": "OPUS",
  "audio/flac": "FLAC",
  "audio/aac": "AAC",
  "audio/mp4": "M4A",
  "audio/pcm": "PCM",

  "application/pdf": "PDF",
  "application/msword": "DOC",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
    "DOCX",
  "application/vnd.ms-excel": "XLS",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "XLSX",
  "application/vnd.ms-powerpoint": "PPT",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation":
    "PPTX",
  "application/zip": "ZIP",
  "application/x-zip-compressed": "ZIP",
  "application/x-rar-compressed": "RAR",
  "application/x-7z-compressed": "7Z",
  "application/json": "JSON",
  "text/plain": "TXT",
  "text/csv": "CSV",
  "text/html": "HTML",
  "text/markdown": "MD",
};

const getExtFromName = (name?: string) => {
  if (!name) {
    return "";
  }
  const idx = name.lastIndexOf(".");
  if (idx < 0 || idx === name.length - 1) {
    return "";
  }
  return name.slice(idx + 1).toUpperCase();
};

/**
 * UploadItem 的统一 MIME 解析入口。
 *
 * 调用方传入 file.type 时保持原始语义；未传 type 时，FileList 仍可基于 url/name 做常见文件展示兜底。
 * 如果 url/name 也无法推断，调用方仍需要传入 image/* / video/* / audio/* 这类大类 hint，否则会按普通文件展示。
 */
export function getUploadItemMime(file?: UploadItem): string {
  if (!file) {
    return "";
  }

  const name = file.name ?? file.originFile?.name;
  const url = file.url ?? file.response?.url;

  return file.type || inferMimeFromUrl(url) || inferMimeFromUrl(name) || "";
}

export function formatFileType(file?: UploadItem): string {
  if (!file) {
    return "";
  }

  const name = file.name ?? file.originFile?.name;
  const mime = getUploadItemMime(file);
  const normalizedMime = mime.trim().toLowerCase();

  if (normalizedMime && MIME_TO_LABEL[normalizedMime]) {
    return MIME_TO_LABEL[normalizedMime];
  }

  const extFromName = getExtFromName(name);
  if (extFromName) {
    return extFromName;
  }

  if (normalizedMime) {
    const subtype = normalizedMime.split("/")[1];
    if (subtype) {
      return subtype.split(";")[0].replace(/^x-/, "").toUpperCase();
    }
  }

  return "";
}

export function getTagType(file: UploadItem) {
  const type = getUploadItemMime(file);
  const isImage = type.includes("image");
  const isVideo = type.includes("video");
  const isAudio = type.includes("audio");
  const isPdf = type.includes("pdf");
  const isMedia = isImage || isVideo || isAudio;

  return {
    isImage,
    isVideo,
    isAudio,
    isMedia,
    isPdf,
  };
}
