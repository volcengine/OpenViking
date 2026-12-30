/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import clsx from "clsx";
import { useConfig } from "../../../../config-provider";
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Check, Copy, Download, Minus, Plus, RotateCcw } from "lucide-react";

import useCopy from "../../../../../hooks/use-copy";
import type {
  MDRendererMermaidAction,
  MDRendererMermaidProps,
  MDRendererMermaidRenderType,
  MDRendererMermaidThemeConfig,
} from "../../types";
import { MDRendererMermaidActionKey } from "../../types";
import { useRuntimeContext } from "../../ui/runtime-context";
import { LightMermaid } from "../light-mermaid";
import { useMermaidRenderer } from "./use-mermaid-renderer";

const MIN_SCALE = 0.5;
const MAX_SCALE = 3;
const SCALE_STEP = 0.2;
const DEFAULT_FEATURES = {
  source: true,
  zoom: true,
  download: true,
  copy: true,
};

let nextDiagramId = 0;

const clampScale = (value: number) =>
  Math.min(MAX_SCALE, Math.max(MIN_SCALE, value));

const getSvgSize = (svg: SVGSVGElement) => {
  const viewBox = svg.viewBox?.baseVal;
  if (viewBox?.width && viewBox?.height) {
    return { width: viewBox.width, height: viewBox.height };
  }

  const bounds = svg.getBoundingClientRect();
  return {
    width: bounds.width || Number(svg.getAttribute("width")) || 800,
    height: bounds.height || Number(svg.getAttribute("height")) || 600,
  };
};

const loadImage = (url: string) =>
  new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("Unable to load Mermaid SVG"));
    image.src = url;
  });

const canvasToBlob = (canvas: HTMLCanvasElement) =>
  new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) {
        resolve(blob);
      } else {
        reject(new Error("Unable to encode Mermaid PNG"));
      }
    }, "image/png");
  });

const downloadSvgAsPng = async (svg: SVGSVGElement) => {
  const clone = svg.cloneNode(true) as SVGSVGElement;
  const { width, height } = getSvgSize(svg);
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  clone.setAttribute("width", String(width));
  clone.setAttribute("height", String(height));
  clone.style.removeProperty("transform");
  clone.style.removeProperty("transform-origin");
  clone.style.removeProperty("transition");
  clone.style.removeProperty("cursor");

  const serialized = new XMLSerializer().serializeToString(clone);
  const svgUrl = URL.createObjectURL(
    new Blob([serialized], { type: "image/svg+xml;charset=utf-8" }),
  );

  try {
    const image = await loadImage(svgUrl);
    const canvas = document.createElement("canvas");
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.max(1, Math.round(width * ratio));
    canvas.height = Math.max(1, Math.round(height * ratio));

    const context = canvas.getContext("2d");
    if (!context) {
      throw new Error("Unable to create PNG canvas");
    }

    context.scale(ratio, ratio);
    context.drawImage(image, 0, 0, width, height);
    const png = await canvasToBlob(canvas);
    const pngUrl = URL.createObjectURL(png);

    try {
      const anchor = document.createElement("a");
      anchor.download = `mermaid-${Date.now()}.png`;
      anchor.href = pngUrl;
      anchor.click();
    } finally {
      URL.revokeObjectURL(pngUrl);
    }
  } finally {
    URL.revokeObjectURL(svgUrl);
  }
};

const renderCustomAction = (action: MDRendererMermaidAction) => {
  if (React.isValidElement(action.target)) {
    return <React.Fragment key={action.key}>{action.target}</React.Fragment>;
  }
  if (typeof action.target === "function") {
    return React.createElement(action.target, { key: action.key });
  }
  return null;
};

export const MermaidDiagram = ({
  code,
  className,
  streamStatus,
  options,
  onCopyCode,
  onRenderTypeChange,
  onDownload,
  onRenderError,
}: MDRendererMermaidProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("markdown");

  const [instanceId] = useState(() => ++nextDiagramId);
  const graphRef = useRef<HTMLDivElement>(null);
  const graphContentRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<
    | {
        pointerId: number;
        x: number;
        y: number;
      }
    | undefined
  >(undefined);
  const callbacksRef = useRef({
    onCopyCode,
    onRenderTypeChange,
    onDownload,
    onRenderError,
  });
  callbacksRef.current = {
    onCopyCode,
    onRenderTypeChange,
    onDownload,
    onRenderError,
  };

  const { mode, translate } = useRuntimeContext();
  const features = {
    ...DEFAULT_FEATURES,
    ...(options?.features ?? {}),
  };
  const configuredInitialType =
    options?.defaultRenderType === "source" && features.source
      ? "source"
      : "diagram";
  const [renderType, setRenderType] = useState<MDRendererMermaidRenderType>(
    configuredInitialType,
  );
  const [scale, setScale] = useState(1);
  const [position, setPosition] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [downloadError, setDownloadError] = useState(false);
  const { copied, copy } = useCopy(1500);

  const configSignature = JSON.stringify(options?.config ?? {});
  const resolvedConfig = useMemo<MDRendererMermaidThemeConfig>(() => {
    const config = JSON.parse(configSignature) as MDRendererMermaidThemeConfig;
    return {
      ...config,
      theme: config.theme ?? (mode === "dark" ? "dark" : "neutral"),
    };
  }, [configSignature, mode]);

  const resetViewport = useCallback(() => {
    setScale(1);
    setPosition({ x: 0, y: 0 });
    setDragging(false);
    dragRef.current = undefined;
  }, []);

  const diagram = useMermaidRenderer({
    code,
    config: resolvedConfig,
    enabled: renderType === "diagram",
    instanceId,
    onIdentityReset: resetViewport,
    onRenderError,
    streamStatus,
    throttleMs: options?.throttleMs,
  });
  const canZoom =
    features.zoom &&
    renderType === "diagram" &&
    !!diagram.result &&
    !diagram.error;

  useEffect(() => {
    const graph = graphRef.current;
    if (!graph || !canZoom) {
      return;
    }

    const handleWheel = (event: WheelEvent) => {
      if (event.deltaY === 0) {
        return;
      }
      event.preventDefault();
      const delta = event.deltaY > 0 ? -0.1 : 0.1;
      setScale((current) => clampScale(current + delta));
    };

    // React 的 onWheel 使用被动监听，无法取消浏览器的默认滚动。
    graph.addEventListener("wheel", handleWheel, { passive: false });
    return () => graph.removeEventListener("wheel", handleWheel);
  }, [canZoom]);

  useEffect(() => {
    if (!features.source && renderType === "source") {
      setRenderType("diagram");
    }
  }, [features.source, renderType]);

  useEffect(() => {
    if (diagram.result && graphContentRef.current) {
      diagram.result.bindFunctions?.(graphContentRef.current);
    }
  }, [diagram.result]);

  const setView = (next: MDRendererMermaidRenderType) => {
    if (next === renderType || (next === "source" && !features.source)) {
      return;
    }
    setRenderType(next);
    callbacksRef.current.onRenderTypeChange?.(next, code);
  };

  const handleCopy = () => {
    void copy(code).then((ok) => {
      if (ok) {
        callbacksRef.current.onCopyCode?.(code, "mermaid");
      }
    });
  };

  const handleDownload = async () => {
    const svg = graphContentRef.current?.querySelector("svg");
    if (!svg) {
      return;
    }

    setDownloadError(false);
    try {
      await downloadSvgAsPng(svg);
      callbacksRef.current.onDownload?.(code, "png");
    } catch {
      setDownloadError(true);
    }
  };

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!features.zoom || !diagram.result) {
      return;
    }

    event.currentTarget.setPointerCapture?.(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
    };
    setDragging(true);
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) {
      return;
    }

    const deltaX = event.clientX - drag.x;
    const deltaY = event.clientY - drag.y;
    drag.x = event.clientX;
    drag.y = event.clientY;
    setPosition((current) => ({
      x: current.x + deltaX,
      y: current.y + deltaY,
    }));
  };

  const stopDragging = (event: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId !== event.pointerId) {
      return;
    }

    event.currentTarget.releasePointerCapture?.(event.pointerId);
    dragRef.current = undefined;
    setDragging(false);
  };

  const defaultActions = useMemo<MDRendererMermaidAction[]>(() => {
    if (renderType === "source") {
      return features.copy
        ? [{ key: MDRendererMermaidActionKey.Copy, target: null }]
        : [];
    }

    const actions: MDRendererMermaidAction[] = [];
    if (features.zoom) {
      actions.push(
        { key: MDRendererMermaidActionKey.ZoomOut, target: null },
        { key: MDRendererMermaidActionKey.ZoomReset, target: null },
        { key: MDRendererMermaidActionKey.ZoomIn, target: null },
      );
    }
    if (features.download) {
      actions.push({ key: MDRendererMermaidActionKey.Download, target: null });
    }
    return actions;
  }, [features.copy, features.download, features.zoom, renderType]);

  const resolvedActions =
    typeof options?.actions === "function"
      ? options.actions(defaultActions)
      : options?.actions
        ? [...defaultActions, ...options.actions]
        : defaultActions;

  const renderBuiltInAction = (key: MDRendererMermaidActionKey) => {
    switch (key) {
      case MDRendererMermaidActionKey.ZoomOut:
        return (
          <button
            key={key}
            type="button"
            className={`${prefixCls}__mermaid-action ${prefixCls}__mermaid-action--icon`}
            title={translate.mermaidZoomOutTitle}
            aria-label={translate.mermaidZoomOutTitle}
            disabled={!diagram.result || scale <= MIN_SCALE}
            onClick={() =>
              setScale((current) => clampScale(current - SCALE_STEP))
            }
          >
            <Minus size={16} />
          </button>
        );
      case MDRendererMermaidActionKey.ZoomReset:
        return (
          <button
            key={key}
            type="button"
            className={`${prefixCls}__mermaid-action ${prefixCls}__mermaid-action--reset`}
            title={translate.mermaidZoomResetTitle}
            aria-label={translate.mermaidZoomResetTitle}
            disabled={!diagram.result}
            onClick={resetViewport}
          >
            <RotateCcw size={15} />
            <span>{Math.round(scale * 100)}%</span>
          </button>
        );
      case MDRendererMermaidActionKey.ZoomIn:
        return (
          <button
            key={key}
            type="button"
            className={`${prefixCls}__mermaid-action ${prefixCls}__mermaid-action--icon`}
            title={translate.mermaidZoomInTitle}
            aria-label={translate.mermaidZoomInTitle}
            disabled={!diagram.result || scale >= MAX_SCALE}
            onClick={() =>
              setScale((current) => clampScale(current + SCALE_STEP))
            }
          >
            <Plus size={16} />
          </button>
        );
      case MDRendererMermaidActionKey.Download:
        return (
          <button
            key={key}
            type="button"
            className={`${prefixCls}__mermaid-action ${prefixCls}__mermaid-action--icon`}
            title={translate.mermaidDownloadTitle}
            aria-label={translate.mermaidDownloadTitle}
            disabled={!diagram.result}
            onClick={() => void handleDownload()}
          >
            <Download size={16} />
          </button>
        );
      case MDRendererMermaidActionKey.Copy:
        return (
          <button
            key={key}
            type="button"
            className={clsx(
              `${prefixCls}__mermaid-action ${prefixCls}__mermaid-action--icon`,
              copied && `${prefixCls}__mermaid-action--copied`,
            )}
            title={
              copied ? translate.mermaidCopiedTitle : translate.mermaidCopyTitle
            }
            aria-label={
              copied ? translate.mermaidCopiedTitle : translate.mermaidCopyTitle
            }
            onClick={handleCopy}
          >
            {copied ? <Check size={16} /> : <Copy size={16} />}
          </button>
        );
      default:
        return null;
    }
  };

  const renderBody = () => {
    if (renderType === "source") {
      return <LightMermaid code={code} streamStatus={streamStatus} />;
    }

    if (diagram.error) {
      return (
        <div className={`${prefixCls}__mermaid-error`} role="alert">
          <div className={`${prefixCls}__mermaid-error-message`}>
            {translate.mermaidErrorText}
          </div>
          <LightMermaid code={code} streamStatus={streamStatus} />
        </div>
      );
    }

    if (!diagram.result) {
      return (
        <div
          className={`${prefixCls}__mermaid-source-preview`}
          aria-busy={diagram.pending}
        >
          <LightMermaid code={code} streamStatus={streamStatus} />
          {diagram.pending ? (
            <div className={`${prefixCls}__mermaid-status`} role="status">
              {translate.mermaidUpdatingText}
            </div>
          ) : null}
        </div>
      );
    }

    return (
      <div
        ref={graphRef}
        className={clsx(
          `${prefixCls}__mermaid`,
          features.zoom && `${prefixCls}__mermaid--interactive`,
          dragging && `${prefixCls}__mermaid--dragging`,
        )}
        aria-busy={diagram.pending}
        data-copy-text={code}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={stopDragging}
        onPointerCancel={stopDragging}
      >
        <div
          className={`${prefixCls}__mermaid-viewport`}
          style={{
            transform: `translate(${position.x}px, ${position.y}px) scale(${scale})`,
          }}
        >
          <div
            ref={graphContentRef}
            className={`${prefixCls}__mermaid-graph-content`}
            // Mermaid's strict security level sanitizes the generated SVG.
            dangerouslySetInnerHTML={{ __html: diagram.result.svg }}
          />
        </div>
        {diagram.pending ? (
          <div className={`${prefixCls}__mermaid-status`} role="status">
            {translate.mermaidUpdatingText}
          </div>
        ) : null}
      </div>
    );
  };

  return (
    <div
      className={clsx(`${prefixCls}__mermaid-shell`, className)}
      data-copy-text={code}
    >
      <div className={`${prefixCls}__mermaid-header`}>
        {features.source ? (
          <div
            className={`${prefixCls}__mermaid-switch`}
            role="tablist"
            aria-label={`${translate.mermaidDiagramTitle} / ${translate.mermaidSourceTitle}`}
          >
            <button
              type="button"
              role="tab"
              aria-selected={renderType === "diagram"}
              className={clsx(
                `${prefixCls}__mermaid-switch-item`,
                renderType === "diagram" &&
                  `${prefixCls}__mermaid-switch-item--active`,
              )}
              onClick={() => setView("diagram")}
            >
              {translate.mermaidDiagramTitle}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={renderType === "source"}
              className={clsx(
                `${prefixCls}__mermaid-switch-item`,
                renderType === "source" &&
                  `${prefixCls}__mermaid-switch-item--active`,
              )}
              onClick={() => setView("source")}
            >
              {translate.mermaidSourceTitle}
            </button>
          </div>
        ) : (
          <span className={`${prefixCls}__mermaid-title`}>
            {translate.mermaidDiagramTitle}
          </span>
        )}
        <div className={`${prefixCls}__mermaid-actions`}>
          {resolvedActions.map((action) =>
            action.target === null
              ? renderBuiltInAction(action.key as MDRendererMermaidActionKey)
              : renderCustomAction(action),
          )}
        </div>
      </div>
      {downloadError ? (
        <div className={`${prefixCls}__mermaid-download-error`} role="alert">
          {translate.mermaidDownloadErrorText}
        </div>
      ) : null}
      {renderBody()}
    </div>
  );
};

export default MermaidDiagram;
