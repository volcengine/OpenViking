/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useRendererLoading } from "../../core/use-renderer-loading";

import { useEffect, useRef, useState, type FC } from "react";
import { Checkbox } from "@arco-design/web-react";
import { useConfig } from "../../../config-provider";
import type { ContentRendererProps } from "../../core/types";
import type { DownloadReason } from "../../core/capabilities";
import type { CadThumbnail, PreparedCadDocument } from "./types";
import { CadPreviewNotice } from "./CadPreviewNotice";
import { CadUpdateNotice } from "./CadUpdateNotice";
import type { CadUpdateState } from "./render/update-monitor";
import { CadRenderLimitError } from "./render/scheduler";
import {
  createCadViewport,
  CadWebglError,
  type CadViewport,
} from "./render/viewport";
import { safeThumbnailSize } from "./render/view";

type Props = ContentRendererProps<PreparedCadDocument>;

function SavedThumbnail({
  thumbnail,
  label,
  className,
  onReady,
  onFailure,
}: {
  thumbnail: CadThumbnail;
  label: string;
  className: string;
  onReady: () => void;
  onFailure: () => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const callbacks = useRef({ onReady, onFailure });
  callbacks.current = { onReady, onFailure };
  useEffect(() => {
    const canvas = canvasRef.current;
    if (
      !canvas ||
      !safeThumbnailSize(
        thumbnail.width,
        thumbnail.height,
        thumbnail.pixels.byteLength,
      )
    ) {
      callbacks.current.onFailure();
      return;
    }
    try {
      const context = canvas.getContext("2d");
      if (!context) {
        callbacks.current.onFailure();
        return;
      }
      canvas.width = thumbnail.width;
      canvas.height = thumbnail.height;
      context.putImageData(
        new ImageData(
          new Uint8ClampedArray(thumbnail.pixels),
          thumbnail.width,
          thumbnail.height,
        ),
        0,
        0,
      );
    } catch {
      canvas.width = canvas.height = 0;
      callbacks.current.onFailure();
      return;
    }
    const frame = requestAnimationFrame(() => callbacks.current.onReady());
    return () => {
      cancelAnimationFrame(frame);
      canvas.width = canvas.height = 0;
    };
  }, [thumbnail]);
  return (
    <canvas
      ref={canvasRef}
      role="img"
      aria-label={label}
      className={className}
    />
  );
}

export const CadViewer: FC<Props> = (props) => {
  const { active, content, fileName, prepared, locale, theme, viewMode } =
    props;
  const prefix = `${useConfig().getPrefixCls("file-viewer")}-cad`;
  const hostRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<CadViewport | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const current = useRef(props);
  current.current = props;
  const [useThumbnail, setUseThumbnail] = useState(
    prepared?.kind === "thumbnail",
  );
  const [description, setDescription] = useState(
    prepared?.kind === "thumbnail" ? prepared.fallbackDescription : "",
  );
  const [progress, setProgress] = useState(85);
  const [ready, setReady] = useState(false);
  const [update, setUpdate] = useState<CadUpdateState>({ status: "idle" });
  const [focused, setFocused] = useState(false);
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const geometryMode = useRef(viewMode ?? "2d");
  if (!useThumbnail) geometryMode.current = viewMode ?? "2d";
  const [hiddenLayers, setHiddenLayers] = useState<ReadonlySet<string>>(
    new Set(
      prepared?.kind === "geometry"
        ? prepared.layers
            .filter((layer) => !layer.visible)
            .map((layer) => layer.id)
        : [],
    ),
  );
  const hiddenLayersRef = useRef(hiddenLayers);
  hiddenLayersRef.current = hiddenLayers;
  const english = locale === "en-US";
  const thumbnail = prepared?.thumbnail;
  const backup = (reason: DownloadReason, message: string) => {
    setUpdate({ status: "idle" });
    if (thumbnail) {
      controllerRef.current?.abort();
      viewportRef.current?.dispose();
      viewportRef.current = null;
      current.current.registerHandle(null);
      setReady(false);
      setDescription(message);
      setUseThumbnail(true);
    } else {
      current.current.fallbackToDownload(reason, { description: message });
    }
  };
  const backupRef = useRef(backup);
  backupRef.current = backup;

  useEffect(() => {
    // 来源更换时，即使准备结果被复用，也不能沿用旧来源的视口或更新状态。
    if (!prepared || !active || current.current.content !== content) return;
    current.current.onViewerStateChange({
      availableViewModes:
        useThumbnail ||
        prepared.kind === "thumbnail" ||
        !prepared.diagnostics.has3d
          ? ["2d"]
          : ["2d", "3d"],
      selectionTool: { active: false, enabled: false },
    });
    if (useThumbnail || prepared.kind === "thumbnail") {
      current.current.registerHandle(null);
      return;
    }
    const host = hostRef.current;
    if (!host) return;
    const controller = new AbortController();
    controllerRef.current = controller;
    const handleError = (error: unknown) => {
      if (controller.signal.aborted) return;
      if (error instanceof CadWebglError) {
        backupRef.current(
          "webgl-unavailable",
          english
            ? "WebGL is unavailable. Showing the saved preview when available."
            : "当前环境无法使用 WebGL，尝试显示文件保存时的缩略图。",
        );
      } else if (error instanceof CadRenderLimitError) {
        backupRef.current(
          "cad-security-limit",
          english
            ? "The drawing exceeded the safe display budget. Showing the saved preview when available."
            : "图纸超过安全显示预算，尝试显示文件保存时的缩略图。",
        );
      } else {
        current.current.reportError(error);
      }
    };
    setReady(false);
    setUpdate({ status: "idle" });
    setProgress(85);
    const background = getComputedStyle(host).backgroundColor;
    const buildTimeout = window.setTimeout(
      () =>
        backupRef.current(
          "cad-timeout",
          english
            ? "Drawing setup timed out. Showing the saved preview when available."
            : "图纸场景建立超时，尝试显示文件保存时的缩略图。",
        ),
      20_000,
    );
    void createCadViewport(host, prepared, {
      signal: controller.signal,
      background,
      theme: current.current.theme,
      viewMode: current.current.viewMode ?? "2d",
      hiddenLayers: hiddenLayersRef.current,
      focusMain: focusedRef.current,
      onProgress: (value) => {
        if (!controller.signal.aborted)
          setProgress(Math.min(99, Math.floor(85 + value * 14)));
      },
      onZoom: (zoom) => {
        if (!controller.signal.aborted)
          current.current.onViewerStateChange({ zoom });
      },
      onError: handleError,
      onUpdate: (state) => {
        if (!controller.signal.aborted) setUpdate(state);
      },
      onLimitExceeded: () =>
        backupRef.current(
          "cad-security-limit",
          english
            ? "The display memory budget is exhausted. Showing the saved preview when available."
            : "显示内存预算不足，尝试显示文件保存时的缩略图。",
        ),
      onContextLost: () =>
        backupRef.current(
          "webgl-unavailable",
          english
            ? "The graphics context was lost. Showing the saved preview when available."
            : "图形上下文已丢失，尝试显示文件保存时的缩略图。",
        ),
    })
      .then((viewport) => {
        clearTimeout(buildTimeout);
        if (controller.signal.aborted) {
          viewport.dispose();
          return;
        }
        viewportRef.current = viewport;
        viewport.setViewMode(current.current.viewMode ?? "2d");
        viewport.setBackground(
          getComputedStyle(host).backgroundColor,
          current.current.theme,
        );
        current.current.registerHandle(viewport.handle);
        setProgress(100);
        setReady(true);
      })
      .catch((error: unknown) => {
        clearTimeout(buildTimeout);
        handleError(error);
      });
    return () => {
      clearTimeout(buildTimeout);
      controller.abort();
      viewportRef.current?.dispose();
      viewportRef.current = null;
      current.current.registerHandle(null);
      if (controllerRef.current === controller) controllerRef.current = null;
    };
  }, [active, content, prepared, useThumbnail, english]);

  useEffect(() => {
    viewportRef.current?.setViewMode(viewMode ?? "2d");
  }, [viewMode]);
  useEffect(() => {
    if (hostRef.current)
      viewportRef.current?.setBackground(
        getComputedStyle(hostRef.current).backgroundColor,
        theme,
      );
  }, [theme]);

  useRendererLoading(props.onLoadingChange, !ready, {
    phase: "render",
    label:
      useThumbnail || prepared?.kind === "thumbnail"
        ? english
          ? "Loading saved preview"
          : "正在加载保存时缩略图"
        : english
          ? "Building drawing"
          : "正在建立图纸场景",
    value: (progress - 85) / 14,
    estimated: true,
  });
  if (!prepared) return null;
  const native = useThumbnail || prepared.kind === "thumbnail";
  const updateReason =
    update.status === "paused" && update.reason === "timeout"
      ? "cad-timeout"
      : "preview-cancelled";
  const updateDescription = english
    ? "The view update did not finish. Download the original drawing or retry preview."
    : "视图更新未完成，可下载原图纸或重新预览。";
  const visibleLayerCount =
    prepared.kind === "geometry"
      ? prepared.layers.filter((layer) => !hiddenLayers.has(layer.id)).length
      : 0;
  return (
    <section
      className={prefix}
      data-file-viewer-cad
      data-cad-preview-kind={native ? "thumbnail" : "geometry"}
      aria-label={fileName}
    >
      {!native && prepared.kind === "geometry" && prepared.layers.length > 0 ? (
        <details className={`${prefix}__layers`}>
          <summary>
            <span>
              {english ? "Layers" : "图层"} ({prepared.layers.length})
            </span>
            <span className={`${prefix}__layer-count`} aria-live="polite">
              {visibleLayerCount}/{prepared.layers.length}{" "}
              {english ? "shown" : "显示中"}
            </span>
          </summary>
          <p className={`${prefix}__layer-hint`}>
            {english
              ? "Check a layer to show it; uncheck to hide it."
              : "勾选显示图层，取消勾选隐藏图层。"}
          </p>
          <div
            className={`${prefix}__layer-list`}
            role="group"
            aria-label={english ? "Layer visibility" : "图层显隐"}
          >
            {prepared.layers.slice(0, 500).map((layer) => {
              const visible = !hiddenLayers.has(layer.id);
              return (
                <Checkbox
                  key={layer.id}
                  className={`${prefix}__layer-option`}
                  data-visible={visible}
                  title={
                    layer.visible
                      ? layer.name
                      : `${layer.name} · ${english ? "Hidden in the original drawing" : "原文件中已隐藏"}`
                  }
                  disabled={
                    !ready || update.status === "paused" || !layer.visible
                  }
                  checked={visible}
                  onChange={(checked) => {
                    setHiddenLayers((previous) => {
                      const next = new Set(previous);
                      if (checked) next.delete(layer.id);
                      else next.add(layer.id);
                      return next;
                    });
                    viewportRef.current?.setLayerVisible(layer.id, checked);
                  }}
                >
                  <span className={`${prefix}__layer-content`}>
                    <span className={`${prefix}__layer-name`}>
                      {layer.name}
                    </span>
                    <span
                      className={`${prefix}__layer-state`}
                      aria-hidden="true"
                    >
                      {!layer.visible
                        ? english
                          ? "Hidden in file"
                          : "原图隐藏"
                        : visible
                          ? english
                            ? "Shown"
                            : "显示"
                          : english
                            ? "Hidden"
                            : "隐藏"}
                    </span>
                  </span>
                </Checkbox>
              );
            })}
          </div>
        </details>
      ) : null}
      <div
        className={`${prefix}__stage`}
        ref={hostRef}
        aria-busy={!native && update.status === "updating"}
      >
        {native && thumbnail ? (
          <SavedThumbnail
            thumbnail={thumbnail}
            label={fileName ?? "DWG"}
            className={`${prefix}__thumbnail`}
            onReady={() => {
              setProgress(100);
              setReady(true);
            }}
            onFailure={() =>
              current.current.fallbackToDownload("cad-no-drawable-content", {
                description: english
                  ? "The saved preview cannot be displayed. Download the original file."
                  : "保存时缩略图无法显示，请下载原文件。",
              })
            }
          />
        ) : null}
        {!native ? (
          <CadUpdateNotice
            state={update}
            english={english}
            className={`${prefix}__update`}
            canUse2d={viewMode === "3d"}
            onCancel={() => viewportRef.current?.cancelUpdate()}
            onRetry={() => viewportRef.current?.resumeUpdate()}
            onUse2d={() =>
              current.current.onViewerStateChange({ viewMode: "2d" })
            }
            onThumbnail={
              thumbnail
                ? () => backupRef.current(updateReason, updateDescription)
                : undefined
            }
            onDownload={() =>
              current.current.fallbackToDownload(updateReason, {
                description: updateDescription,
              })
            }
          />
        ) : null}
      </div>
      {prepared.kind === "geometry" && (thumbnail || prepared.focusBounds) ? (
        <div className={`${prefix}__actions`}>
          {thumbnail ? (
            <button
              type="button"
              className={`${prefix}__action`}
              disabled={!ready}
              onClick={() => {
                if (native) {
                  setReady(false);
                  setProgress(85);
                  setDescription("");
                  current.current.onViewerStateChange({
                    availableViewModes: prepared.diagnostics.has3d
                      ? ["2d", "3d"]
                      : ["2d"],
                    viewMode: geometryMode.current,
                  });
                  setUseThumbnail(false);
                } else
                  backupRef.current(
                    "cad-no-drawable-content",
                    english
                      ? "Switched to the saved thumbnail."
                      : "已切换至文件保存时的缩略图。",
                  );
              }}
            >
              {native
                ? english
                  ? "Return to geometry preview"
                  : "返回几何预览"
                : english
                  ? "Show saved preview"
                  : "查看保存时缩略图"}
            </button>
          ) : null}
          {!native && prepared.focusBounds ? (
            <>
              <button
                type="button"
                className={`${prefix}__action`}
                disabled={!ready || update.status === "paused"}
                aria-pressed={focused}
                onClick={() => {
                  const next = !focused;
                  viewportRef.current?.setFocusMain(next);
                  setFocused(next);
                }}
              >
                {focused
                  ? english
                    ? "Show all"
                    : "显示全部"
                  : english
                    ? "Focus main drawing"
                    : "聚焦主体"}
              </button>
              <span>
                {english
                  ? "Suggested framing may leave distant objects outside the view. Show all restores the full drawing."
                  : "建议取景可能让远处对象移出视野，可通过“显示全部”恢复全图。"}
              </span>
            </>
          ) : null}
        </div>
      ) : null}
      <CadPreviewNotice
        prepared={prepared}
        native={native}
        english={english}
        description={description}
        className={`${prefix}__notice`}
      />
    </section>
  );
};

export default CadViewer;
