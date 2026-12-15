/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
export interface FileViewerSaveAsPayload {
  blob: Blob;
  fileName?: string;
}

export interface FileViewerSaveAsBridgePayload {
  bytes: ArrayBuffer;
  fileName?: string;
}

export interface FileViewerHostEnvironment {
  isElectron: boolean;
}

declare global {
  interface Window {
    __AGENTIC_FILE_VIEWER_ELECTRON__?: boolean;
    __AGENTIC_FILE_VIEWER_SAVE_AS__?: (
      payload: FileViewerSaveAsBridgePayload,
    ) => Promise<void> | void;
  }
}

export const detectHostEnvironment = (): FileViewerHostEnvironment => {
  if (typeof window === "undefined") return { isElectron: false };
  return { isElectron: window.__AGENTIC_FILE_VIEWER_ELECTRON__ === true };
};

export const saveWithHostBridge = async (payload: FileViewerSaveAsPayload) => {
  if (typeof window === "undefined") return false;
  const bridge = window.__AGENTIC_FILE_VIEWER_SAVE_AS__;
  if (!bridge) return false;
  try {
    const bytes = await payload.blob.arrayBuffer();
    await bridge({ bytes, fileName: payload.fileName });
    return true;
  } catch {
    return false;
  }
};

export const resolveBrowserDownloadURL = (href?: string) => {
  if (href?.trim()) {
    try {
      const url = new URL(href, document.baseURI);
      if (["http:", "https:", "blob:"].includes(url.protocol)) return url.href;
    } catch {
      // Invalid URLs must never become document navigation.
    }
  }
  throw new Error("The file download address is invalid or unsupported.");
};

export const triggerBrowserDownload = ({
  blob,
  fileName,
  href,
}: {
  blob?: Blob;
  fileName?: string;
  href?: string;
}) => {
  const downloadURL = blob ? undefined : resolveBrowserDownloadURL(href);
  const objectUrl = blob ? URL.createObjectURL(blob) : undefined;
  const anchor = document.createElement("a");
  anchor.href = objectUrl ?? downloadURL ?? "";
  anchor.download = fileName ?? "download";
  // Remote servers may ignore `download` and serve inline content instead.
  // Native fallbacks must never replace the document hosting the viewer.
  if (downloadURL) anchor.target = "_blank";
  anchor.rel = "noopener noreferrer";
  try {
    anchor.click();
  } finally {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }
};
