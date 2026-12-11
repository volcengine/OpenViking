/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { Button, Progress } from "@arco-design/web-react";
import type { CadUpdateState } from "./render/update-monitor";

export function CadUpdateNotice({
  state,
  english,
  className,
  canUse2d,
  onCancel,
  onRetry,
  onUse2d,
  onThumbnail,
  onDownload,
}: {
  state: CadUpdateState;
  english: boolean;
  className: string;
  canUse2d: boolean;
  onCancel: () => void;
  onRetry: () => void;
  onUse2d: () => void;
  onThumbnail?: () => void;
  onDownload: () => void;
}) {
  if (state.status === "idle") return null;
  const updating = state.status === "updating";
  const message = updating
    ? english
      ? "Updating view. The last complete image is still displayed."
      : "正在更新视图，暂时显示上一次完整画面。"
    : state.reason === "timeout"
      ? english
        ? "View update timed out. This drawing is too complex for the current graphics environment. The last complete image is still displayed."
        : "视图更新超时，当前图形环境处理这份图纸较慢。仍显示上一次完整画面。"
      : english
        ? "View update stopped. The last complete image is still displayed."
        : "视图更新已停止，仍显示上一次完整画面。";
  return (
    <div className={className} data-cad-update={state.status}>
      <span role="status">{message}</span>
      {updating ? (
        <div
          role="progressbar"
          aria-label={english ? "View update progress" : "视图更新进度"}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.floor(state.progress * 100)}
        >
          <Progress
            percent={Math.floor(state.progress * 100)}
            size="small"
            showText={false}
            aria-hidden="true"
          />
        </div>
      ) : null}
      <div className={`${className}-actions`}>
        {updating ? (
          <Button size="mini" onClick={onCancel}>
            {english ? "Stop update" : "停止更新"}
          </Button>
        ) : (
          <Button size="mini" onClick={onRetry}>
            {english ? "Retry update" : "重试更新"}
          </Button>
        )}
        {canUse2d ? (
          <Button size="mini" onClick={onUse2d}>
            {english ? "Use 2D" : "切换二维"}
          </Button>
        ) : null}
        {onThumbnail ? (
          <Button size="mini" onClick={onThumbnail}>
            {english ? "Show saved preview" : "查看保存时缩略图"}
          </Button>
        ) : null}
        <Button size="mini" onClick={onDownload}>
          {english ? "Use download" : "转为下载"}
        </Button>
      </div>
    </div>
  );
}
