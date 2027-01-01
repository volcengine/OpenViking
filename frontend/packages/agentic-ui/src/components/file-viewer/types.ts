/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { MouseEvent } from "react";
import type { FileViewerCoreProps, FileViewerFileType } from "./core/types";

/** 文件内容的读取方式；引用模式允许 Adapter 直接消费 URL。 */
export type FileViewerSourceMode = "content" | "reference";

/** FileViewer 接受的源数据种类。 */
export type FileViewerSourceKind = "file" | "url" | "bytes";

/**
 * FileViewer 的文件来源。
 *
 * `fileType` 是调用方提供的最高优先级格式提示；`mode` 仅声明资源读取方式，
 * 不改变 Adapter 的格式匹配规则。
 */
export type FileSource =
  | {
      /** 使用浏览器 File 对象作为来源。 */
      kind: "file";
      /** 要预览的原始 File。 */
      file: File;
      /** 覆盖 File.name 的展示名称。 */
      name?: string;
      /** 调用方提供的显式格式提示，优先级高于扩展名与 MIME。 */
      fileType?: string;
      /** 读取完整内容或按引用交给 Adapter。 */
      mode?: FileViewerSourceMode;
    }
  | {
      /** 使用 URL 作为来源。 */
      kind: "url";
      /** 文件资源地址。 */
      url: string;
      /** URL 无法提供稳定文件名时使用的展示名称。 */
      name?: string;
      /** 调用方提供的显式格式提示，优先级高于扩展名与 MIME。 */
      fileType?: string;
      /** 读取完整内容或把 URL 引用交给 Adapter。 */
      mode?: FileViewerSourceMode;
    }
  | {
      /** 使用内存字节作为来源。 */
      kind: "bytes";
      /** 文件的完整二进制内容。 */
      bytes: ArrayBuffer | Uint8Array;
      /** 必需的展示名称，也用于扩展名推断。 */
      name: string;
      /** 调用方提供的显式格式提示，优先级高于扩展名。 */
      fileType?: string;
      /** 字节来源只支持内容式读取。 */
      mode?: Extract<FileViewerSourceMode, "content">;
    };

/** FileViewer 渲染器接收到的页面主题。 */
export type FileViewerTheme = "light" | "dark";

/** FileViewer 内置文案支持的语言。 */
export type FileViewerLocale = "en-US" | "zh-CN";

/** 主文件之外、由格式 Adapter 按 key 读取的伴随资源。 */
export interface FileViewerResource {
  /** Adapter 用于匹配资源的稳定标识，通常为相对路径或文件名。 */
  key: string;
  /** 伴随资源的数据来源。 */
  source: FileSource;
}

/**
 * 一体化 FileViewer 的属性。
 *
 * 与 FileViewerCore 使用同一套输入、能力和生命周期回调，但内置完整格式集合，
 * 因此调用方不能替换 `adapters`。
 */
export type FileViewerProps = Omit<FileViewerCoreProps, "adapters"> & {
  /** PDF、Word、PPT 预览背板；默认开启，关闭后去除预览底色、外围留白和页间距。 */
  documentBackdrop?: boolean;
  /** Markdown 链接点击；传入后由回调接管导航。 */
  onLinkClick?: FileViewerLinkClickHandler;
  /** 除默认的 http/https/mailto/tel 外，额外视为安全的 Markdown 链接协议。 */
  allowedLinkProtocols?: readonly string[];
};

/** 用户点击的原始文档链接；相对路径由业务侧结合当前文档解析。 */
export interface FileViewerLinkClickInfo {
  /** Markdown 解析后的原始目标地址（可能包含 URI 编码），不基于下载 URL 或页面地址补全。 */
  url: string;
  /** 当前预览文件的展示名称。 */
  fileName?: string;
  /** 当前预览文件的格式标识。 */
  fileType: FileViewerFileType;
}

/** 传入回调即接管链接点击；组件阻止默认导航，由业务侧处理目标地址。 */
export type FileViewerLinkClickHandler = (
  event: MouseEvent,
  link: FileViewerLinkClickInfo,
) => void;
