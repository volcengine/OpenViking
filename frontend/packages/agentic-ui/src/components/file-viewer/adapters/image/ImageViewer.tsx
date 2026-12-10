/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useRendererLoading } from "../../core/use-renderer-loading";

import { useConfig } from "../../../config-provider";
import MobileContextProvider from "@arco-design/mobile-react/esm/context-provider";
import MobileImagePreview from "@arco-design/mobile-react/esm/image-preview";
import "@arco-design/mobile-react/esm/image-preview/style/css/index.js";
import DesktopImage from "@arco-design/web-react/es/Image";
import {
  type FC,
  type PointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import type {
  ContentRendererProps,
  FileViewerSelection,
  ImageRegion,
  ViewerSelectionToolState,
} from "../../core/types";
import {
  ANNOTATION_BORDER_OPACITY_CSS_VALUE,
  ANNOTATION_COLOR_CSS_VALUE,
  ANNOTATION_FILL_OPACITY_CSS_VALUE,
} from "../../shared";
import { ImageAnnotationOverlay } from "./ImageAnnotationOverlay";
import type { ImageSelectionPayload } from "./types";

type Props = ContentRendererProps;

type RectRegion = Extract<ImageRegion, { kind: "rect" }>;

interface ImageSelectionToolOptions {
  defaultActive?: boolean;
  enabled: boolean;
  label?: string;
}

interface ImageViewerOptions {
  selectionTool?: ImageSelectionToolOptions;
}

interface DraftRegion {
  end: readonly [number, number];
  start: readonly [number, number];
}

export { normalizeImageRegion } from "./ImageAnnotationOverlay";

const DEFAULT_SELECTION_LABEL = "Region select";
const MIN_REGION_SIZE = 0.002;

const clampUnit = (value: number) =>
  Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;

const normalizeRectRegion = (
  start: readonly [number, number],
  end: readonly [number, number],
): RectRegion => {
  const x1 = clampUnit(start[0]);
  const y1 = clampUnit(start[1]);
  const x2 = clampUnit(end[0]);
  const y2 = clampUnit(end[1]);
  const x = Math.min(x1, x2);
  const y = Math.min(y1, y2);
  return {
    height: Math.abs(y2 - y1),
    kind: "rect",
    width: Math.abs(x2 - x1),
    x,
    y,
  };
};

const toDomRect = ({
  height,
  width,
  x,
  y,
}: {
  height: number;
  width: number;
  x: number;
  y: number;
}): DOMRectReadOnly => {
  if (typeof DOMRectReadOnly !== "undefined" && DOMRectReadOnly.fromRect) {
    return DOMRectReadOnly.fromRect({ height, width, x, y });
  }
  return {
    bottom: y + height,
    height,
    left: x,
    right: x + width,
    toJSON: () => ({ height, width, x, y }),
    top: y,
    width,
    x,
    y,
  } as DOMRectReadOnly;
};

const getRenderedImageRect = (image: HTMLImageElement): DOMRect => {
  const bounds = image.getBoundingClientRect();
  const naturalWidth = image.naturalWidth || bounds.width;
  const naturalHeight = image.naturalHeight || bounds.height;
  if (
    naturalWidth <= 0 ||
    naturalHeight <= 0 ||
    bounds.width <= 0 ||
    bounds.height <= 0
  ) {
    return bounds;
  }
  const imageRatio = naturalWidth / naturalHeight;
  const boundsRatio = bounds.width / bounds.height;
  if (boundsRatio > imageRatio) {
    const width = bounds.height * imageRatio;
    return new DOMRect(
      bounds.x + (bounds.width - width) / 2,
      bounds.y,
      width,
      bounds.height,
    );
  }
  const height = bounds.width / imageRatio;
  return new DOMRect(
    bounds.x,
    bounds.y + (bounds.height - height) / 2,
    bounds.width,
    height,
  );
};

const findImageElement = (stage: HTMLDivElement | null) =>
  stage?.querySelector("img") ?? null;

const getPointerPosition = (
  event: PointerEvent<HTMLDivElement>,
  image: HTMLImageElement | null,
): readonly [number, number] | undefined => {
  if (!image) return undefined;
  const rect = getRenderedImageRect(image);
  if (rect.width <= 0 || rect.height <= 0) return undefined;
  const x = (event.clientX - rect.left) / rect.width;
  const y = (event.clientY - rect.top) / rect.height;
  if (x < 0 || x > 1 || y < 0 || y > 1) return undefined;
  return [clampUnit(x), clampUnit(y)];
};

const createSelectionPayload = (
  fileType: string,
  viewMode: Props["viewMode"],
  image: HTMLImageElement | null,
  naturalSize: { height: number; width: number },
  regions: readonly RectRegion[],
): FileViewerSelection | null => {
  if (regions.length === 0) return null;
  const rendered = image ? getRenderedImageRect(image) : undefined;
  const rects = rendered
    ? regions.map((region) =>
        toDomRect({
          height: region.height * rendered.height,
          width: region.width * rendered.width,
          x: rendered.left + region.x * rendered.width,
          y: rendered.top + region.y * rendered.height,
        }),
      )
    : [];
  const payload: ImageSelectionPayload = {
    naturalHeight: naturalSize.height,
    naturalWidth: naturalSize.width,
    regions,
    type: "image-regions",
  };
  return {
    anchor: rects.length > 0 ? { rects } : undefined,
    fileType,
    payload,
    viewMode,
  };
};

const ImageSelectionOverlay: FC<{
  draft?: DraftRegion;
  naturalHeight: number;
  naturalWidth: number;
  onDeleteRegion: (index: number) => void;
  prefixCls: string;
  regions: readonly RectRegion[];
}> = ({
  draft,
  naturalHeight,
  naturalWidth,
  onDeleteRegion,
  prefixCls,
  regions,
}) => {
  const draftRegion = draft
    ? normalizeRectRegion(draft.start, draft.end)
    : undefined;
  if (naturalWidth <= 0 || naturalHeight <= 0) return null;
  return (
    <svg
      aria-hidden="true"
      className={`${prefixCls}-image__selection-overlay`}
      data-selection-overlay
      preserveAspectRatio="xMidYMid meet"
      viewBox={`0 0 ${naturalWidth} ${naturalHeight}`}
    >
      {regions.map((region, index) => (
        <rect
          className={`${prefixCls}-image__selection-region`}
          data-selection-region={index}
          fill={ANNOTATION_COLOR_CSS_VALUE}
          fillOpacity={ANNOTATION_FILL_OPACITY_CSS_VALUE}
          height={region.height * naturalHeight}
          key={`selection-${index}`}
          stroke={ANNOTATION_COLOR_CSS_VALUE}
          strokeOpacity={ANNOTATION_BORDER_OPACITY_CSS_VALUE}
          strokeWidth="2"
          vectorEffect="non-scaling-stroke"
          width={region.width * naturalWidth}
          x={region.x * naturalWidth}
          y={region.y * naturalHeight}
          onPointerDown={(event) => {
            event.stopPropagation();
          }}
          onClick={(event) => {
            event.stopPropagation();
            onDeleteRegion(index);
          }}
        />
      ))}
      {draftRegion && (
        <rect
          className={`${prefixCls}-image__selection-region is-draft`}
          fill={ANNOTATION_COLOR_CSS_VALUE}
          fillOpacity={ANNOTATION_FILL_OPACITY_CSS_VALUE}
          height={draftRegion.height * naturalHeight}
          stroke={ANNOTATION_COLOR_CSS_VALUE}
          strokeDasharray="4 3"
          strokeOpacity={ANNOTATION_BORDER_OPACITY_CSS_VALUE}
          strokeWidth="2"
          vectorEffect="non-scaling-stroke"
          width={draftRegion.width * naturalWidth}
          x={draftRegion.x * naturalWidth}
          y={draftRegion.y * naturalHeight}
        />
      )}
    </svg>
  );
};

interface ImageViewerProps extends Props {
  emitSelection?: (selection: FileViewerSelection | null) => void;
  options?: ImageViewerOptions;
}

export const ImageViewer: FC<ImageViewerProps> = ({
  annotations = [],
  content,
  emitSelection,
  env,
  fallbackToDownload,
  fileName,
  onLoadingChange,
  fileType,
  onViewerStateChange,
  options,
  registerHandle,
  theme,
  viewMode,
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("file-viewer");

  const [objectUrl, setObjectUrl] = useState<string>();
  const [open, setOpen] = useState(false);
  const [imageLoaded, setImageLoaded] = useState(false);
  useRendererLoading(onLoadingChange, !imageLoaded);
  const [naturalSize, setNaturalSize] = useState({ height: 0, width: 0 });
  const selectionToolEnabled =
    options?.selectionTool?.enabled === true && !!emitSelection;
  const selectionToolLabel =
    options?.selectionTool?.label ?? DEFAULT_SELECTION_LABEL;
  const [selectionActive, setSelectionActiveState] = useState(
    selectionToolEnabled && options?.selectionTool?.defaultActive === true,
  );
  const selectionActiveRef = useRef(selectionActive);
  const [regions, setRegions] = useState<RectRegion[]>([]);
  const [draft, setDraft] = useState<DraftRegion>();
  const stageRef = useRef<HTMLDivElement>(null);

  const getSelectionToolState = useCallback(
    (): ViewerSelectionToolState => ({
      active: selectionActiveRef.current,
      enabled: selectionToolEnabled,
      label: selectionToolLabel,
    }),
    [selectionToolEnabled, selectionToolLabel],
  );

  const emitRegions = useCallback(
    (nextRegions: readonly RectRegion[]) => {
      emitSelection?.(
        createSelectionPayload(
          fileType,
          viewMode,
          findImageElement(stageRef.current),
          naturalSize,
          nextRegions,
        ),
      );
    },
    [emitSelection, fileType, naturalSize, viewMode],
  );

  const setSelectionActive = useCallback(
    (active: boolean) => {
      const next = selectionToolEnabled && active;
      selectionActiveRef.current = next;
      setSelectionActiveState(next);
      if (!next) {
        setDraft(undefined);
        setRegions([]);
        emitSelection?.(null);
      }
      onViewerStateChange({
        selectionTool: {
          active: next,
          enabled: selectionToolEnabled,
          label: selectionToolLabel,
        },
      });
    },
    [
      emitSelection,
      onViewerStateChange,
      selectionToolEnabled,
      selectionToolLabel,
    ],
  );

  useEffect(() => {
    if (!selectionToolEnabled) {
      registerHandle(null);
      return;
    }
    const handle = {
      selectionTool: {
        getState: getSelectionToolState,
        setActive: setSelectionActive,
        toggle: () => setSelectionActive(!selectionActiveRef.current),
      },
    };
    registerHandle(handle);
    onViewerStateChange({ selectionTool: getSelectionToolState() });
    return () => registerHandle(null);
  }, [
    getSelectionToolState,
    onViewerStateChange,
    registerHandle,
    selectionToolEnabled,
    setSelectionActive,
  ]);

  useEffect(() => {
    if (!selectionToolEnabled) return;
    const next =
      selectionToolEnabled && options?.selectionTool?.defaultActive === true;
    selectionActiveRef.current = next;
    setSelectionActiveState(next);
    onViewerStateChange({
      selectionTool: { active: next, enabled: true, label: selectionToolLabel },
    });
  }, [
    onViewerStateChange,
    options?.selectionTool?.defaultActive,
    selectionToolEnabled,
    selectionToolLabel,
  ]);

  useEffect(() => {
    let active = true;
    void content
      .getObjectURL()
      .then((url) => {
        if (active) setObjectUrl(url);
      })
      .catch(() => {
        if (active) fallbackToDownload("media-load-failed");
      });
    return () => {
      active = false;
    };
  }, [content, fallbackToDownload]);

  const handlePointerDown = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      if (!selectionActive || !selectionToolEnabled) return;
      const point = getPointerPosition(
        event,
        findImageElement(stageRef.current),
      );
      if (!point) return;
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.setPointerCapture?.(event.pointerId);
      setDraft({ end: point, start: point });
    },
    [selectionActive, selectionToolEnabled],
  );

  const handlePointerMove = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      if (!selectionActive || !selectionToolEnabled || !draft) return;
      const point = getPointerPosition(
        event,
        findImageElement(stageRef.current),
      );
      if (!point) return;
      event.preventDefault();
      setDraft((current) => (current ? { ...current, end: point } : current));
    },
    [draft, selectionActive, selectionToolEnabled],
  );

  const handlePointerUp = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      if (!selectionActive || !selectionToolEnabled || !draft) return;
      event.preventDefault();
      event.stopPropagation();
      const point =
        getPointerPosition(event, findImageElement(stageRef.current)) ??
        draft.end;
      const region = normalizeRectRegion(draft.start, point);
      setDraft(undefined);
      if (region.width < MIN_REGION_SIZE || region.height < MIN_REGION_SIZE)
        return;
      setRegions((current) => {
        const next = [...current, region];
        emitRegions(next);
        return next;
      });
    },
    [draft, emitRegions, selectionActive, selectionToolEnabled],
  );

  const deleteRegion = useCallback(
    (index: number) => {
      setRegions((current) => {
        const next = current.filter(
          (_, currentIndex) => currentIndex !== index,
        );
        emitRegions(next);
        return next;
      });
    },
    [emitRegions],
  );

  return (
    <div
      className={`${prefixCls}-image`}
      data-file-viewer-image
      data-selection-active={selectionActive ? true : undefined}
      data-theme={theme}
      role="region"
      aria-label={fileName}
    >
      <div
        className={`${prefixCls}-image__stage`}
        ref={stageRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
      >
        {objectUrl ? (
          <DesktopImage
            alt={fileName ?? ""}
            className={`${prefixCls}-image__img`}
            loader={null}
            preview={!env.isMobile && !selectionActive}
            previewProps={{
              className: `${prefixCls}-image__preview`,
              getPopupContainer: agenticConfig.getPopupContainer,
              visible: !env.isMobile && !selectionActive && open,
              onVisibleChange: (visible) => setOpen(visible),
            }}
            src={objectUrl}
            onClick={() => {
              if (!selectionActive) setOpen(true);
            }}
            onError={() => fallbackToDownload("media-load-failed")}
            onLoad={(event) => {
              const image = event.currentTarget;
              setImageLoaded(true);
              setNaturalSize({
                height: image.naturalHeight,
                width: image.naturalWidth,
              });
            }}
          />
        ) : null}
        <ImageAnnotationOverlay
          annotations={annotations}
          naturalHeight={naturalSize.height}
          naturalWidth={naturalSize.width}
        />
        {selectionToolEnabled && selectionActive ? (
          <ImageSelectionOverlay
            draft={draft}
            naturalHeight={naturalSize.height}
            naturalWidth={naturalSize.width}
            regions={regions}
            onDeleteRegion={deleteRegion}
            prefixCls={prefixCls}
          />
        ) : null}
      </div>
      {objectUrl && env.isMobile ? (
        <MobileContextProvider
          isDarkMode={theme === "dark"}
          darkModeSelector=""
        >
          <MobileImagePreview
            className={agenticConfig.getPrefixCls(
              "file-viewer-image-mobile-preview",
            )}
            getContainer={agenticConfig.getPopupContainer}
            close={() => setOpen(false)}
            images={[{ src: objectUrl }]}
            openIndex={open ? 0 : -1}
            onClose={() => setOpen(false)}
            showIndicator={false}
          />
        </MobileContextProvider>
      ) : null}
    </div>
  );
};

export const createImageViewerComponent = (
  options: ImageViewerOptions,
  emitSelection?: (selection: FileViewerSelection | null) => void,
): FC<ContentRendererProps> => {
  const ImageViewerWithOptions: FC<ContentRendererProps> = (props) => (
    <ImageViewer {...props} emitSelection={emitSelection} options={options} />
  );
  return ImageViewerWithOptions;
};
