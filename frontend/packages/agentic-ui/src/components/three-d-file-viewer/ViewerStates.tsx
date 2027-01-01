/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../config-provider";

import { Button } from "@arco-design/web-react";

import { type ModelLoadPhase } from "./model-loading";

const clampProgress = (progress: number) =>
  Number.isFinite(progress) ? Math.min(100, Math.max(0, progress)) : 0;

export const LoadingState = ({
  progress,
  phase,
}: {
  progress: number;
  phase: ModelLoadPhase;
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("3d-viewer");

  const value = clampProgress(progress);
  const circumference = 2 * Math.PI * 50;
  return (
    <div
      className={`${prefixCls}__state ${prefixCls}__loading`}
      role="status"
      aria-live="polite"
      aria-label="模型加载中"
    >
      <div
        className={`${prefixCls}__progress`}
        role="progressbar"
        aria-label="模型加载进度"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(value)}
      >
        <svg viewBox="0 0 120 120" aria-hidden="true">
          <circle
            cx="60"
            cy="60"
            r="50"
            fill="none"
            stroke="rgb(var(--success-6))"
            strokeWidth="8"
            strokeLinecap="round"
            strokeDasharray={`${circumference * (value / 100)} ${circumference}`}
          />
        </svg>
        <span>{Math.round(value)}%</span>
      </div>
      <span className={`${prefixCls}__phase`}>
        {phase === "reading"
          ? "正在读取模型"
          : phase === "parsing"
            ? "正在解析模型"
            : "正在准备场景"}
      </span>
    </div>
  );
};

export const DefaultError = ({ error }: { error: Error }) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("3d-viewer");
  return (
    <div className={`${prefixCls}__state ${prefixCls}__error`} role="alert">
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M12 3 2.8 19h18.4L12 3Zm0 5.5v5m0 3v.1" />
      </svg>
      <strong>模型加载失败</strong>
      <span>{error.message}</span>
    </div>
  );
};

const MouseGlyph = ({ action }: { action: "left" | "wheel" | "right" }) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("3d-viewer");
  return (
    <svg className={`${prefixCls}__mouse`} viewBox="0 0 18 24" aria-hidden="true">
      <path d="M9 1.5c-4 0-6.5 3-6.5 7v7c0 4 2.5 7 6.5 7s6.5-3 6.5-7v-7c0-4-2.5-7-6.5-7Z" />
      {action === "left" ? <path d="M3 8.5h6v-7" /> : null}
      {action === "right" ? <path d="M9 1.5v7h6" /> : null}
      {action === "wheel" ? <path d="M9 4.5v4" /> : null}
    </svg>
  );
};

export const InteractionHint = () => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("3d-viewer");
  return (
    <div className={`${prefixCls}__hint`} role="note" aria-label="操作提示">
      <Button
        type="text"
        size="mini"
        shape="circle"
        aria-label="显示操作提示"
        icon={
          <svg className={`${prefixCls}__bulb`} viewBox="0 0 24 24" aria-hidden="true">
            <path d="M4 11a1 1 0 0 1 0 2H3a1 1 0 0 1 0-2h1Zm8-9a1 1 0 0 1 1 1v1a1 1 0 0 1-2 0V3a1 1 0 0 1 1-1Zm9 9a1 1 0 0 1 0 2h-1a1 1 0 0 1 0-2h1ZM4.9 4.9a1 1 0 0 1 1.4 0l.7.7A1 1 0 0 1 5.6 7l-.7-.7a1 1 0 0 1 0-1.4Zm12.8 0a1 1 0 0 1 1.4 1.4l-.7.7A1 1 0 0 1 17 5.6l.7-.7ZM14 18a1 1 0 0 1 1 1 3 3 0 0 1-6 0 1 1 0 0 1 1-1h4Zm-2-12a6 6 0 0 1 3.6 10.8 1 1 0 0 1-.6.2H9a1 1 0 0 1-.6-.2A6 6 0 0 1 12 6Z" />
          </svg>
        }
      />
      <div className={`${prefixCls}__hint-details`}>
        <i />
        <span>
          <MouseGlyph action="left" />
          旋转
        </span>
        <span>
          <MouseGlyph action="wheel" />
          缩放
        </span>
        <span>
          <MouseGlyph action="right" />
          平移
        </span>
      </div>
    </div>
  );
};
