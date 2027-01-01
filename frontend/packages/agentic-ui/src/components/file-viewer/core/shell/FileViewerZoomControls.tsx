/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../config-provider";
import { Button, Input, Tooltip } from "@arco-design/web-react";
import { type FC, useEffect, useRef, useState } from "react";

import { ReactComponent as FitPageIcon } from "../../assets/toolbar-fit-page.svg";
import { ReactComponent as FitWidthIcon } from "../../assets/toolbar-fit-width.svg";
import { ReactComponent as ZoomInIcon } from "../../assets/toolbar-zoom-in.svg";
import { ReactComponent as ZoomOutIcon } from "../../assets/toolbar-zoom-out.svg";
import type { MessageKey } from "../../shared";
import type { ViewerHandle, ViewerZoomState } from "../types";
import { TOOLBAR_ICON_BUTTON_PROPS } from "./buttonProps";

interface Props {
  handle?: ViewerHandle["zoom"];
  state?: ViewerZoomState;
  t: (key: MessageKey) => string;
}

const formatPercentage = (scale: number) =>
  String(Number((scale * 100).toFixed(2)));

export const FileViewerZoomControls: FC<Props> = ({ handle, state, t }) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("file-viewer");
  const percentage = formatPercentage(state?.value ?? 1);
  const [draft, setDraft] = useState(percentage);
  const dirtyRef = useRef(false);
  const cancelledRef = useRef(false);

  useEffect(() => {
    if (!dirtyRef.current) setDraft(percentage);
  }, [percentage]);

  const commitZoom = () => {
    if (cancelledRef.current) {
      cancelledRef.current = false;
      dirtyRef.current = false;
      setDraft(percentage);
      return;
    }
    if (!dirtyRef.current) {
      setDraft(percentage);
      return;
    }
    dirtyRef.current = false;
    const text = draft.trim().replace(/\s*%$/, "");
    if (!/^\d+(?:\.\d+)?$/.test(text)) {
      setDraft(percentage);
      return;
    }
    const requested = Number(text) / 100;
    if (!Number.isFinite(requested) || requested <= 0) {
      setDraft(percentage);
      return;
    }
    const next = Math.min(
      state?.max ?? Infinity,
      Math.max(state?.min ?? 0, requested),
    );
    setDraft(formatPercentage(next));
    if (next !== state?.value) handle?.zoomTo?.(next);
  };

  return (
    <div className={`${prefixCls}__zoom-controls`}>
      <div className={`${prefixCls}__zoom-controls-scale`}>
        <Button
          {...TOOLBAR_ICON_BUTTON_PROPS}
          aria-label={t("toolbar.zoomOut")}
          className={`${prefixCls}__zoom-action`}
          disabled={state?.min !== undefined && state.value <= state.min}
          title={t("toolbar.zoomOut")}
          type="text"
          icon={<ZoomOutIcon aria-hidden="true" />}
          onClick={() => handle?.zoomOut()}
        />
        {handle?.zoomTo && state ? (
          <span className={`${prefixCls}__zoom-editor`}>
            <Input
              aria-label={t("toolbar.zoomPercentage")}
              autoComplete="off"
              className={`${prefixCls}__zoom-editor-input`}
              inputMode="decimal"
              maxLength={8}
              size="mini"
              spellCheck={false}
              value={draft}
              onBlur={commitZoom}
              onChange={(value) => {
                dirtyRef.current = true;
                setDraft(value);
              }}
              onFocus={(event) => {
                cancelledRef.current = false;
                event.currentTarget.select();
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  cancelledRef.current = true;
                  event.currentTarget.blur();
                }
              }}
              onPressEnter={(event) => {
                event.preventDefault();
                event.stopPropagation();
                event.currentTarget.blur();
              }}
            />
            <span aria-hidden="true">%</span>
          </span>
        ) : (
          <span className={`${prefixCls}__zoom-info`} aria-live="polite">
            {percentage}%
          </span>
        )}
        <Button
          {...TOOLBAR_ICON_BUTTON_PROPS}
          aria-label={t("toolbar.zoomIn")}
          className={`${prefixCls}__zoom-action`}
          disabled={state?.max !== undefined && state.value >= state.max}
          title={t("toolbar.zoomIn")}
          type="text"
          icon={<ZoomInIcon aria-hidden="true" />}
          onClick={() => handle?.zoomIn()}
        />
      </div>
      <span aria-hidden="true" className={`${prefixCls}__toolbar-divider`} />
      <div className={`${prefixCls}__zoom-controls-fit`}>
        <Tooltip content={t("toolbar.fitContainer")} position="top">
          <Button
            {...TOOLBAR_ICON_BUTTON_PROPS}
            aria-label={t("toolbar.fitContainer")}
            className={`${prefixCls}__zoom-action`}
            disabled={!handle?.fitContainer}
            type="text"
            icon={<FitPageIcon aria-hidden="true" />}
            onClick={() => handle?.fitContainer?.()}
          />
        </Tooltip>
        <Tooltip content={t("toolbar.fitWidth")} position="top">
          <Button
            {...TOOLBAR_ICON_BUTTON_PROPS}
            aria-label={t("toolbar.fitWidth")}
            className={`${prefixCls}__zoom-action`}
            disabled={!handle?.fitWidth}
            type="text"
            icon={<FitWidthIcon aria-hidden="true" />}
            onClick={() => handle?.fitWidth?.()}
          />
        </Tooltip>
      </div>
    </div>
  );
};
