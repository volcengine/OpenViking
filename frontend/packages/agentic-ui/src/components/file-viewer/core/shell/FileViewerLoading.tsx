/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { Button, Progress } from "@arco-design/web-react";
import type { ReactNode } from "react";
import { useConfig } from "../../../config-provider";
import type { MessageKey } from "../../shared";
import type { FileViewerSlots, LoadingSlotProps } from "../types";
import { TOOLBAR_TEXT_BUTTON_PROPS } from "./buttonProps";

interface Props extends LoadingSlotProps {
  loadingFallback?: ReactNode;
  slots?: FileViewerSlots;
  t: (key: MessageKey) => string;
}

export const FileViewerLoading = ({
  fileName,
  state,
  progress,
  onCancel,
  loadingFallback,
  slots,
  t,
}: Props) => {
  const prefixCls = useConfig().getPrefixCls("file-viewer");
  if (loadingFallback) return loadingFallback;
  const Slot = slots?.loading;
  if (Slot) return <Slot {...{ fileName, state, progress, onCancel }} />;
  const label =
    progress?.label ||
    t(
      state === "resolving"
        ? "loading.resolving"
        : state === "assessing"
          ? "loading.assessing"
          : state === "preparing"
            ? "loading.preparing"
            : "loading.loading",
    );
  const percent = Math.floor(
    Math.min(0.99, Math.max(0, progress?.value ?? 0)) * 100,
  );
  return (
    <div
      className={`${prefixCls}__state ${prefixCls}__loading`}
      role="status"
      aria-live="polite"
    >
      <span className={`${prefixCls}__loading-label`}>{label}</span>
      <div
        className={`${prefixCls}__loading-progress`}
        data-indeterminate={progress?.value === undefined || undefined}
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={progress?.value === undefined ? undefined : percent}
      >
        <Progress
          aria-hidden="true"
          percent={progress?.value === undefined ? 30 : percent}
          animation
          showText={false}
          width="100%"
        />
      </div>
      {progress?.value !== undefined && (
        <span className={`${prefixCls}__loading-percent`}>
          {percent}%{progress.estimated ? ` (${t("loading.estimated")})` : ""}
        </span>
      )}
      {onCancel && (
        <div className={`${prefixCls}__actions`}>
          <Button {...TOOLBAR_TEXT_BUTTON_PROPS} onClick={onCancel}>
            {t("confirm.cancel")}
          </Button>
        </div>
      )}
    </div>
  );
};
