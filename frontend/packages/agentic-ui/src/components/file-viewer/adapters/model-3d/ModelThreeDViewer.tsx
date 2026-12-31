/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useRendererLoading } from "../../core/use-renderer-loading";

import { useConfig } from "../../../config-provider";
import { type FC, useCallback, useRef, useState } from "react";

import type { ContentRendererProps } from "../../core/types";
import type { Prepared3DModel } from "../../core/types";

type Props = ContentRendererProps<Prepared3DModel> & { showToolbar?: boolean };

const MISSING_RESOURCE_RE = /缺少|missing|not found|cannot find|无法.*资源/i;
const WEBGL_RE = /webgl|WebGL|context|GPU/i;
const SECURITY_LIMIT_RE = /security|limit|too large|exceed|超限|安全/i;

const classifyError = (error: unknown) => {
  if (
    error &&
    typeof error === "object" &&
    "downloadReason" in error &&
    (error.downloadReason === "3d-worker-unavailable" ||
      error.downloadReason === "3d-security-limit")
  )
    return error.downloadReason;
  const message = error instanceof Error ? error.message : String(error);
  if (MISSING_RESOURCE_RE.test(message)) return "missing-3d-resource" as const;
  if (WEBGL_RE.test(message)) return "webgl-unavailable" as const;
  if (SECURITY_LIMIT_RE.test(message)) return "3d-security-limit" as const;
  return "corrupt-or-unsupported-3d" as const;
};

export const ModelThreeDViewer: FC<Props> = ({
  active,
  fallbackToDownload,
  fileName,
  locale,
  onLoadingChange,
  prepared,
  reportError,
  showToolbar = true,
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("file-viewer");

  const reportedRef = useRef(false);
  const [loaded, setLoaded] = useState(false);
  const [progress, setProgress] = useState(0);
  useRendererLoading(onLoadingChange, !loaded, {
    phase: "render",
    label: "",
    value: progress / 100,
    estimated: true,
  });

  const handleError = useCallback(
    (error: Error) => {
      if (reportedRef.current) return;
      reportedRef.current = true;
      const reason = classifyError(error);
      if (
        reason === "missing-3d-resource" ||
        reason === "corrupt-or-unsupported-3d" ||
        reason === "3d-security-limit" ||
        reason === "3d-worker-unavailable" ||
        reason === "webgl-unavailable"
      ) {
        fallbackToDownload(reason);
      } else {
        reportError(error);
      }
    },
    [fallbackToDownload, reportError],
  );

  if (!prepared) return null;

  const { Component: ThreeDViewer, format, mainFile, resourceFiles } = prepared;

  return (
    <div
      className={`${prefixCls}-3d`}
      data-file-viewer-3d
      role="region"
      aria-label={fileName}
    >
      <ThreeDViewer
        active={active}
        locale={locale}
        showToolbar={showToolbar}
        ariaLabel={fileName}
        environment={{ url: null }}
        format={format}
        renderer={format === "step" ? { toneMapping: "none" } : undefined}
        maxFileBytes={prepared.maxFileBytes}
        onError={handleError}
        onProgress={setProgress}
        onLoad={() => setLoaded(true)}
        loadingFallback={() => null}
        resourcePolicy="provided-only"
        resources={resourceFiles}
        source={mainFile}
      />
    </div>
  );
};

export default ModelThreeDViewer;
