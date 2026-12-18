/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useRendererLoading } from "../../core/use-renderer-loading";

import { useConfig } from "../../../config-provider";
import {
  type FC,
  type MouseEvent,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import type {
  FileViewerSelection,
  ReferenceRendererProps,
  ViewerSelectionToolState,
} from "../../core/types";
import { createT } from "../../shared/i18n";
import type { MediaSelectionPayload, MediaTimeRange } from "./types";

type Props = ReferenceRendererProps;
type MediaKind = "audio" | "video";

interface MediaSelectionToolOptions {
  defaultActive?: boolean;
  enabled: boolean;
  label?: string;
}

interface MediaViewerOptions {
  selectionTool?: MediaSelectionToolOptions;
}

interface MediaViewerProps extends Props {
  emitSelection?: (selection: FileViewerSelection | null) => void;
  options?: MediaViewerOptions;
}

interface PlayerInstance {
  destroy: () => void;
  off: (event: string, callback: (...args: unknown[]) => void) => void;
  on: (event: string, callback: (...args: unknown[]) => void) => void;
}

type PlayerConstructor = new (
  config: Record<string, unknown>,
) => PlayerInstance;

const clamp = (value: number, min: number, max: number) =>
  Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : min;

const isValidDuration = (duration: number) =>
  Number.isFinite(duration) && duration > 0;

export const mergeMediaTimeRanges = (
  ranges: readonly MediaTimeRange[],
): MediaTimeRange[] => {
  const normalized = ranges
    .map((range) => ({
      end: Math.max(range.start, range.end),
      start: Math.min(range.start, range.end),
    }))
    .filter((range) => range.end > range.start)
    .sort((first, second) => first.start - second.start);
  const merged: MediaTimeRange[] = [];
  for (const range of normalized) {
    const previous = merged.at(-1);
    if (previous && range.start <= previous.end) {
      previous.end = Math.max(previous.end, range.end);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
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

const createSelectionPayload = ({
  duration,
  fileType,
  mediaType,
  rail,
  ranges,
  viewMode,
}: {
  duration: number;
  fileType: string;
  mediaType: MediaKind;
  rail: HTMLDivElement | null;
  ranges: readonly MediaTimeRange[];
  viewMode: Props["viewMode"];
}): FileViewerSelection | null => {
  if (ranges.length === 0) return null;
  const railRect = rail?.getBoundingClientRect();
  const rects = railRect
    ? ranges.map((range) =>
        toDomRect({
          height: railRect.height,
          width: ((range.end - range.start) / duration) * railRect.width,
          x: railRect.left + (range.start / duration) * railRect.width,
          y: railRect.top,
        }),
      )
    : [];
  const payload: MediaSelectionPayload = {
    duration,
    mediaType,
    ranges,
    type: "media-ranges",
  };
  return {
    anchor: rects.length > 0 ? { rects } : undefined,
    fileType,
    payload,
    viewMode,
  };
};

const findMediaElement = (container: HTMLDivElement | null) =>
  container?.querySelector("video,audio") as HTMLMediaElement | null;

const useMediaDuration = (
  container: RefObject<HTMLDivElement | null>,
  enabled: boolean,
) => {
  const [duration, setDuration] = useState(0);

  useEffect(() => {
    if (!enabled) return;
    let media: HTMLMediaElement | null = null;
    const updateDuration = () => {
      const nextMedia = findMediaElement(container.current);
      if (nextMedia !== media) {
        media?.removeEventListener("durationchange", updateDuration);
        media?.removeEventListener("loadedmetadata", updateDuration);
        media = nextMedia;
        media?.addEventListener("durationchange", updateDuration);
        media?.addEventListener("loadedmetadata", updateDuration);
      }
      setDuration(
        media && isValidDuration(media.duration) ? media.duration : 0,
      );
    };
    updateDuration();
    const timer = window.setInterval(updateDuration, 250);
    return () => {
      window.clearInterval(timer);
      media?.removeEventListener("durationchange", updateDuration);
      media?.removeEventListener("loadedmetadata", updateDuration);
    };
  }, [container, enabled]);

  return duration;
};

const useXgPlayer = (
  container: RefObject<HTMLDivElement | null>,
  config: Record<string, unknown>,
  enabled: boolean,
  onError: () => void,
) => {
  const instanceRef = useRef<PlayerInstance | undefined>(undefined);

  useEffect(() => {
    if (!enabled || !container.current) return;
    let active = true;
    let instance: PlayerInstance | undefined;

    // Attach a native error listener in capture phase BEFORE the player
    // is constructed. xgplayer starts loading on construction; this ensures
    // we don't miss a synchronous error event.
    const nativeErrorHandler = (event: Event) => {
      const tagName = (event.target as HTMLElement | null)?.tagName;
      if (tagName === "VIDEO" || tagName === "AUDIO") {
        onError();
      }
    };
    container.current.addEventListener("error", nativeErrorHandler, true);

    void Promise.all([
      import("xgplayer"),
      import("xgplayer/dist/index.min.css"),
    ])
      .then(([module]) => {
        if (!active || !container.current) return;
        const Player = module.default as unknown as PlayerConstructor;
        instance = new Player({ ...config, el: container.current });
        instance.on("error", onError);
        instance.on("source_error", onError);
        instanceRef.current = instance;
      })
      .catch(() => {
        if (active) onError();
      });

    return () => {
      active = false;
      container.current?.removeEventListener("error", nativeErrorHandler, true);
      if (instance) {
        instance.off("error", onError);
        instance.off("source_error", onError);
        instance.destroy();
      }
      if (instanceRef.current === instance) instanceRef.current = undefined;
    };
  }, [config, container, enabled, onError]);
};

const XgVideoPlayer: FC<{
  containerRef: RefObject<HTMLDivElement | null>;
  fallbackToDownload: Props["fallbackToDownload"];
  locale: Props["locale"];
  prefixCls: string;
  url: string;
}> = ({ containerRef, fallbackToDownload, locale, prefixCls, url }) => {
  const onErrorRef = useRef<() => void>(() =>
    fallbackToDownload("media-error"),
  );
  onErrorRef.current = () => fallbackToDownload("media-error");

  const config = useMemo(
    () => ({
      autoplay: false,
      controls: { autoHide: true, initShow: true },
      height: "100%",
      keyboard: { disableBodyTrigger: true },
      lang: locale === "zh-CN" ? "zh-cn" : "en",
      playbackRate: [0.5, 0.75, 1, 1.25, 1.5, 2],
      seekedStatus: "auto",
      url,
      videoFillMode: "contain",
      width: "100%",
    }),
    [locale, url],
  );
  // Stable callback that reads latest onError via ref
  const stableOnError = useCallback(() => onErrorRef.current(), []);
  useXgPlayer(containerRef, config, true, stableOnError);

  // Detect truncated/unplayable files that never fire a native "error" event.
  // The browser can stay in NETWORK_LOADING (readyState=0) indefinitely for
  // a file with a valid ftyp header but no moov atom.
  useEffect(() => {
    let elapsed = 0;
    const interval = setInterval(() => {
      elapsed += 500;
      const video = containerRef.current?.querySelector("video");
      if (!video) return;
      if (video.readyState >= 1) {
        clearInterval(interval);
        return;
      }
      if (video.error) {
        clearInterval(interval);
        stableOnError();
        return;
      }
      if (elapsed >= 6000) {
        clearInterval(interval);
        stableOnError();
      }
    }, 500);
    return () => clearInterval(interval);
  }, [containerRef, stableOnError]);

  return <div className={`${prefixCls}-media__stage`} ref={containerRef} />;
};

const XgAudioPlayer: FC<{
  containerRef: RefObject<HTMLDivElement | null>;
  fallbackToDownload: Props["fallbackToDownload"];
  locale: Props["locale"];
  prefixCls: string;
  url: string;
}> = ({ containerRef, fallbackToDownload, locale, prefixCls, url }) => {
  const config = useMemo(
    () => ({
      controls: { initShow: true, mode: "flex" },
      height: "100%",
      ignores: ["start", "fullscreen", "cssFullscreen", "pip", "poster"],
      keyboard: { disableBodyTrigger: true },
      lang: locale === "zh-CN" ? "zh-cn" : "en",
      marginControls: true,
      mediaType: "audio",
      playbackRate: [0.5, 0.75, 1, 1.5, 2],
      seekedStatus: "auto",
      url,
      width: "100%",
    }),
    [locale, url],
  );
  const handleError = useMemo(
    () => () => fallbackToDownload("media-error"),
    [fallbackToDownload],
  );
  useXgPlayer(containerRef, config, true, handleError);
  return <div className={`${prefixCls}-media__audio`} ref={containerRef} />;
};

const MediaSelectionRail: FC<{
  active: boolean;
  duration: number;
  hint: string;
  onCancelPending: () => void;
  onDeleteRange: (index: number) => void;
  onRailClick: (event: MouseEvent<HTMLDivElement>) => void;
  pendingStart?: number;
  prefixCls: string;
  railRef: RefObject<HTMLDivElement | null>;
  ranges: readonly MediaTimeRange[];
}> = ({
  active,
  duration,
  hint,
  onCancelPending,
  onDeleteRange,
  onRailClick,
  pendingStart,
  prefixCls,
  railRef,
  ranges,
}) => {
  if (!isValidDuration(duration)) return null;
  return (
    <div
      className={`${prefixCls}-media__selection`}
      data-selection-active={active}
    >
      <span className={`${prefixCls}-media__selection-hint`}>{hint}</span>
      <div
        aria-label="Media range selection"
        className={`${prefixCls}-media__selection-rail`}
        data-selection-rail
        ref={railRef}
        role="button"
        tabIndex={active ? 0 : -1}
        onClick={active ? onRailClick : undefined}
      >
        {ranges.map((range, index) => {
          const left = `${(range.start / duration) * 100}%`;
          const width = `${((range.end - range.start) / duration) * 100}%`;
          return (
            <div
              className={`${prefixCls}-media__selection-range`}
              data-selection-range={index}
              key={`${range.start}-${range.end}-${index}`}
              style={{ left, width }}
            >
              <button
                aria-label={`Remove range ${index + 1} start`}
                className={`${prefixCls}-media__selection-marker is-start`}
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  onDeleteRange(index);
                }}
              />
              <button
                aria-label={`Remove range ${index + 1} end`}
                className={`${prefixCls}-media__selection-marker is-end`}
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  onDeleteRange(index);
                }}
              />
            </div>
          );
        })}
        {pendingStart !== undefined ? (
          <button
            aria-label="Cancel pending range start"
            className={`${prefixCls}-media__selection-pending`}
            style={{ left: `${(pendingStart / duration) * 100}%` }}
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onCancelPending();
            }}
          />
        ) : null}
      </div>
    </div>
  );
};

export const MediaViewer: FC<MediaViewerProps> = ({
  emitSelection,
  fallbackToDownload,
  fileName,
  onLoadingChange,
  fileType,
  locale,
  onViewerStateChange,
  options,
  reference,
  registerHandle,
  theme,
  viewMode,
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("file-viewer");
  const t = createT(locale);

  const [url, setUrl] = useState("");
  const selectionToolEnabled =
    options?.selectionTool?.enabled === true && !!emitSelection;
  const selectionToolLabel = options?.selectionTool?.label ?? "Range select";
  const [selectionActive, setSelectionActiveState] = useState(
    selectionToolEnabled && options?.selectionTool?.defaultActive === true,
  );
  const selectionActiveRef = useRef(selectionActive);
  const [ranges, setRanges] = useState<MediaTimeRange[]>([]);
  const [pendingStart, setPendingStart] = useState<number>();
  const playerContainerRef = useRef<HTMLDivElement>(null);
  const [mediaReady, setMediaReady] = useState(false);
  useRendererLoading(onLoadingChange, !mediaReady);
  useEffect(() => {
    if (!url) return;
    const container = playerContainerRef.current;
    if (!container) return;
    const loaded = () => setMediaReady(true);
    container.addEventListener("loadedmetadata", loaded, true);
    return () => container.removeEventListener("loadedmetadata", loaded, true);
  }, [url]);
  const railRef = useRef<HTMLDivElement>(null);

  const audio =
    fileType === "audio" || /\.(?:mp3|wav)(?:$|[?#])/i.test(fileName ?? "");
  const mediaType: MediaKind = audio ? "audio" : "video";
  const duration = useMediaDuration(playerContainerRef, selectionToolEnabled);

  const emitRanges = useCallback(
    (nextRanges: readonly MediaTimeRange[]) => {
      emitSelection?.(
        isValidDuration(duration)
          ? createSelectionPayload({
              duration,
              fileType,
              mediaType,
              rail: railRef.current,
              ranges: nextRanges,
              viewMode,
            })
          : null,
      );
    },
    [duration, emitSelection, fileType, mediaType, viewMode],
  );

  const getSelectionToolState = useCallback(
    (): ViewerSelectionToolState => ({
      active: selectionActiveRef.current,
      enabled: selectionToolEnabled && isValidDuration(duration),
      label: selectionToolLabel,
    }),
    [duration, selectionToolEnabled, selectionToolLabel],
  );

  const setSelectionActive = useCallback(
    (active: boolean) => {
      const next = selectionToolEnabled && isValidDuration(duration) && active;
      selectionActiveRef.current = next;
      setSelectionActiveState(next);
      if (!next) {
        setPendingStart(undefined);
        setRanges([]);
        emitSelection?.(null);
      }
      onViewerStateChange({
        selectionTool: {
          active: next,
          enabled: selectionToolEnabled && isValidDuration(duration),
          label: selectionToolLabel,
        },
      });
    },
    [
      duration,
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
      selectionToolEnabled &&
      isValidDuration(duration) &&
      options?.selectionTool?.defaultActive === true;
    selectionActiveRef.current = next;
    setSelectionActiveState(next);
    onViewerStateChange({
      selectionTool: {
        active: next,
        enabled: selectionToolEnabled && isValidDuration(duration),
        label: selectionToolLabel,
      },
    });
  }, [
    duration,
    onViewerStateChange,
    options?.selectionTool?.defaultActive,
    selectionToolEnabled,
    selectionToolLabel,
  ]);

  useEffect(() => {
    if (!isValidDuration(duration) && selectionActiveRef.current) {
      setSelectionActive(false);
    }
  }, [duration, setSelectionActive]);

  useEffect(() => {
    let active = true;
    void reference
      .getReferenceURL()
      .then((value) => {
        if (active) setUrl(value);
      })
      .catch(() => {
        if (active) fallbackToDownload("media-error");
      });
    return () => {
      active = false;
    };
  }, [fallbackToDownload, reference]);

  const handleRailClick = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      if (!selectionActive || !isValidDuration(duration)) return;
      const railRect = event.currentTarget.getBoundingClientRect();
      if (railRect.width <= 0) return;
      const time = clamp(
        ((event.clientX - railRect.left) / railRect.width) * duration,
        0,
        duration,
      );
      if (pendingStart === undefined) {
        setPendingStart(time);
        return;
      }
      const nextRange = {
        end: Math.max(pendingStart, time),
        start: Math.min(pendingStart, time),
      };
      setPendingStart(undefined);
      if (nextRange.end <= nextRange.start) return;
      setRanges((current) => {
        const next = mergeMediaTimeRanges([...current, nextRange]);
        emitRanges(next);
        return next;
      });
    },
    [duration, emitRanges, pendingStart, selectionActive],
  );

  const deleteRange = useCallback(
    (index: number) => {
      setRanges((current) => {
        const next = current.filter(
          (_, currentIndex) => currentIndex !== index,
        );
        emitRanges(next);
        return next;
      });
    },
    [emitRanges],
  );

  return (
    <div
      className={`${prefixCls}-media`}
      data-file-viewer-media
      data-media-kind={audio ? "audio" : "video"}
      data-selection-active={selectionActive ? true : undefined}
      data-theme={theme}
      role="region"
      aria-label={fileName}
    >
      {url && audio ? (
        <XgAudioPlayer
          containerRef={playerContainerRef}
          fallbackToDownload={fallbackToDownload}
          locale={locale}
          prefixCls={prefixCls}
          url={url}
        />
      ) : null}
      {url && !audio ? (
        <XgVideoPlayer
          containerRef={playerContainerRef}
          fallbackToDownload={fallbackToDownload}
          locale={locale}
          prefixCls={prefixCls}
          url={url}
        />
      ) : null}
      {selectionToolEnabled && selectionActive ? (
        <MediaSelectionRail
          active={selectionActive}
          duration={duration}
          hint={t(
            pendingStart === undefined
              ? "media.selectionStart"
              : "media.selectionEnd",
          )}
          pendingStart={pendingStart}
          prefixCls={prefixCls}
          railRef={railRef}
          ranges={ranges}
          onCancelPending={() => setPendingStart(undefined)}
          onDeleteRange={deleteRange}
          onRailClick={handleRailClick}
        />
      ) : null}
    </div>
  );
};

export const createMediaViewerComponent = (
  options: MediaViewerOptions,
  emitSelection?: (selection: FileViewerSelection | null) => void,
): FC<ReferenceRendererProps> => {
  const MediaViewerWithOptions: FC<ReferenceRendererProps> = (props) => (
    <MediaViewer {...props} emitSelection={emitSelection} options={options} />
  );
  return MediaViewerWithOptions;
};
