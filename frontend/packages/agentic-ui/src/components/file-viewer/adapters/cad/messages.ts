/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { FileViewerLocale } from "../../types";

export const cadMessages = (locale: FileViewerLocale) => {
  const en = locale === "en-US";
  return {
    runtime: en ? "Loading drawing preview…" : "加载图纸预览…",
    queue: en ? "Waiting to parse drawing…" : "等待图纸解析…",
    read: en ? "Reading drawing…" : "读取图纸…",
    boot: en ? "Starting drawing engine…" : "正在启动图纸引擎…",
    parse: en ? "Parsing drawing…" : "正在解析图纸…",
    compile: en ? "Building geometry…" : "正在构建图形…",
    mount: en ? "Displaying drawing…" : "正在显示图纸…",
    occupied: en
      ? "Drawing preview resources are in use. Download the original file to view it."
      : "当前图纸预览资源已占用，请下载原文件查看。",
    queueTimeout: en
      ? "Waiting for preview resources timed out. Download the original file."
      : "等待预览资源超时，请下载原文件查看。",
    oversized: en
      ? "The drawing exceeds the configured preview size limit. Download the original file."
      : "图纸大小超过配置的预览上限，请下载原文件。",
    workerMissing: en
      ? "This environment does not support the Worker required to parse drawings. Download the original file."
      : "当前环境不支持图纸解析所需的 Worker，请下载原文件。",
    workerBlocked: en
      ? "The drawing engine could not start. Check the Worker asset path and browser security policy, or download the original file."
      : "图纸引擎未能启动，请检查 Worker 资源路径和浏览器安全策略，或下载原文件。",
    bootTimeout: en
      ? "The drawing engine did not become ready in time. Check the Worker asset path and browser security policy, or download the original file."
      : "图纸引擎未在规定时间内就绪，请检查 Worker 资源路径和浏览器安全策略，或下载原文件。",
    parseTimeout: en
      ? "Drawing parsing exceeded the time limit. The saved thumbnail is shown."
      : "图纸解析耗时超过上限，显示保存时缩略图。",
    timeoutDownload: en
      ? "Drawing parsing exceeded the time limit. Download the original file."
      : "图纸解析耗时超过上限，请下载原文件。",
    compileTimeout: en
      ? "Geometry conversion exceeded the safe time limit and was stopped."
      : "图形转换耗时超过安全上限，已停止处理。",
    memoryThumbnail: en
      ? "The drawing exceeds available preview resources. The saved thumbnail is shown."
      : "当前图纸预览超过可用资源预算，显示保存时缩略图。",
    memoryDownload: en
      ? "The drawing exceeds available preview resources. Download the original file."
      : "当前图纸预览超过可用资源预算，请下载原文件查看。",
    twoD: en ? "2D" : "二维",
    threeD: en ? "3D" : "三维",
    failure: (reason: string, description: string) =>
      !en
        ? description
        : reason === "oversized"
          ? "The drawing exceeds the configured preview size limit. Download the original file."
          : reason === "cad-security-limit"
            ? "The drawing exceeds the safe preview budget. Download the original file."
            : reason === "cad-no-drawable-content"
              ? "No supported visible geometry was found. Download the original file."
              : "This drawing version or content cannot be safely previewed. Download the original file.",
  };
};
