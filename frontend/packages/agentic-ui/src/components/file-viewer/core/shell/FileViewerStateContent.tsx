/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../config-provider";
import { Button } from "@arco-design/web-react";
import { CircleAlert, FileWarning } from "lucide-react";
import type { FC, ReactNode } from "react";

import type { DownloadReason } from "../capabilities";
import type { FileViewerSlots } from "../types";
import type { MessageKey } from "../../shared";
import { TOOLBAR_TEXT_BUTTON_PROPS } from "./buttonProps";
import type { WorkState } from "./state";
import { FileViewerLoading } from "./FileViewerLoading";

type Translate = (
  key: MessageKey,
  params?: Record<string, number | string>,
) => string;

interface Props {
  download: (reason: DownloadReason) => Promise<void>;
  fileName?: string;
  loadingFallback?: ReactNode;
  onCancel: () => void;
  onCancelLoading?: () => void;
  onConfirm: () => void;
  onRetry: () => void;
  slots?: FileViewerSlots;
  t: Translate;
  unsupportedFallback?: ReactNode;
  workState: WorkState;
}

export const FileViewerStateContent: FC<Props> = ({
  download,
  fileName,
  loadingFallback,
  onCancel,
  onCancelLoading,
  onConfirm,
  onRetry,
  slots,
  t,
  unsupportedFallback,
  workState,
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("file-viewer");

  if (
    workState.state === "idle" ||
    workState.state === "resolving" ||
    workState.state === "loading" ||
    workState.state === "assessing" ||
    workState.state === "preparing"
  ) {
    return (
      <FileViewerLoading
        fileName={fileName}
        state={workState.state}
        progress={workState.progress}
        onCancel={onCancelLoading}
        loadingFallback={loadingFallback}
        slots={slots}
        t={t}
      />
    );
  }

  if (workState.state === "confirm") {
    const ConfirmSlot = slots?.confirm;
    if (ConfirmSlot) {
      return (
        <ConfirmSlot
          admission={workState.admission}
          fileName={fileName}
          onCancel={onCancel}
          onConfirm={onConfirm}
        />
      );
    }
    return (
      <div className={`${prefixCls}__state ${prefixCls}__state--confirm`}>
        <span>{t("confirm.message", { name: fileName ?? "file" })}</span>
        {workState.admission.description && (
          <span>{workState.admission.description}</span>
        )}
        <div className={`${prefixCls}__actions`}>
          <Button {...TOOLBAR_TEXT_BUTTON_PROPS} onClick={onCancel}>
            {t("confirm.cancel")}
          </Button>
          <Button
            {...TOOLBAR_TEXT_BUTTON_PROPS}
            type="primary"
            onClick={onConfirm}
          >
            {t("confirm.preview")}
          </Button>
        </div>
      </div>
    );
  }

  if (workState.state === "error") {
    const ErrorSlot = slots?.error;
    if (ErrorSlot) {
      return (
        <ErrorSlot
          error={workState.error}
          retry={onRetry}
          onDownload={() => void download("render-failed")}
        />
      );
    }
    return (
      <div className={`${prefixCls}__fallback ${prefixCls}__fallback--error`}>
        <div className={`${prefixCls}__fallback-icon`} aria-hidden="true">
          <CircleAlert size={48} strokeWidth={1.5} />
        </div>
        <div className={`${prefixCls}__fallback-title`}>
          {t("fallback.error")}
        </div>
        <div className={`${prefixCls}__fallback-description`}>
          {workState.error.message}
        </div>
        <div className={`${prefixCls}__actions`}>
          <Button
            {...TOOLBAR_TEXT_BUTTON_PROPS}
            status="warning"
            onClick={onRetry}
          >
            {t("fallback.retry")}
          </Button>
          <Button
            {...TOOLBAR_TEXT_BUTTON_PROPS}
            type="default"
            onClick={() => void download("render-failed")}
          >
            {t("fallback.download")}
          </Button>
        </div>
      </div>
    );
  }

  if (workState.state !== "unsupported") return null;
  const DownloadSlot = slots?.downloadFallback;
  if (DownloadSlot) {
    return (
      <DownloadSlot
        fileName={fileName}
        reason={workState.reason}
        description={workState.description}
        onRetry={workState.reason === "preview-cancelled" ? onRetry : undefined}
        onDownload={() => void download(workState.reason)}
      />
    );
  }
  if (unsupportedFallback) return unsupportedFallback;
  return (
    <div className={`${prefixCls}__fallback`}>
      <div className={`${prefixCls}__fallback-icon`} aria-hidden="true">
        <FileWarning size={48} strokeWidth={1.5} />
      </div>
      <div className={`${prefixCls}__fallback-title`}>
        {t("fallback.unsupported")}
      </div>
      {fileName && (
        <div className={`${prefixCls}__fallback-filename`} title={fileName}>
          {fileName}
        </div>
      )}
      {workState.description && (
        <div className={`${prefixCls}__fallback-description`}>
          {workState.description}
        </div>
      )}
      {workState.reason === "preview-cancelled" && (
        <Button {...TOOLBAR_TEXT_BUTTON_PROPS} onClick={onRetry}>
          {t("fallback.retry")}
        </Button>
      )}
      <Button
        {...TOOLBAR_TEXT_BUTTON_PROPS}
        type="default"
        onClick={() => void download(workState.reason)}
      >
        {t("fallback.download")}
      </Button>
    </div>
  );
};
