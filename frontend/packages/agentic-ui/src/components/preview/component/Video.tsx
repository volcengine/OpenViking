/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
/** biome-ignore-all lint/correctness/useExhaustiveDependencies: event listeners depend on current element */
/** biome-ignore-all lint/a11y/useMediaCaption: captions are provided by upstream media when available */
"use client";

import { useConfig } from "../../config-provider";
import { FC, useEffect, useMemo, useRef, useState } from "react";

import { useT } from "../../../i18n";

function formatDuration(seconds: number) {
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return "";
  }

  if (seconds < 60) {
    const rounded = Math.round(seconds * 10) / 10;
    const text = rounded % 1 === 0 ? rounded.toFixed(0) : rounded.toFixed(1);
    return `${text}s`;
  }

  const totalSeconds = Math.floor(seconds);
  const minutes = Math.floor(totalSeconds / 60);
  const restSeconds = totalSeconds % 60;
  return `${minutes}:${String(restSeconds).padStart(2, "0")}`;
}

interface VideoProps {
  src?: string;
  labelPrefix?: string;
  dragIgnore?: boolean;
}

const Video: FC<VideoProps> = ({ src, labelPrefix, dragIgnore }) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("preview");

  const t = useT("preview");
  const resolvedLabelPrefix = labelPrefix ?? t("video.defaultLabelPrefix");
  const videoRef = useRef<HTMLVideoElement>(null);
  const [duration, setDuration] = useState(0);

  useEffect(() => {
    setDuration(0);

    const el = videoRef.current;
    if (!el) {
      return;
    }

    const handleLoadedMetadata = () => {
      const next = Number.isFinite(el.duration) ? el.duration : 0;
      setDuration(next);
    };

    const handleDurationChange = () => {
      const next = Number.isFinite(el.duration) ? el.duration : 0;
      setDuration(next);
    };

    el.addEventListener("loadedmetadata", handleLoadedMetadata);
    el.addEventListener("durationchange", handleDurationChange);

    return () => {
      el.pause();
      el.currentTime = 0;
      el.removeEventListener("loadedmetadata", handleLoadedMetadata);
      el.removeEventListener("durationchange", handleDurationChange);
    };
  }, [src]);

  const durationText = useMemo(() => formatDuration(duration), [duration]);

  return (
    <div className={`${prefixCls}-component-video-1`}>
      <video
        ref={videoRef}
        className={`${prefixCls}-component-video-2`}
        data-drag-ignore={dragIgnore ? "true" : undefined}
        src={src || ""}
        autoPlay
        playsInline
        preload="metadata"
      />
      {durationText ? (
        <div
          className={`${prefixCls}-component-video-3`}
          data-drag-ignore={dragIgnore ? "true" : undefined}
        >
          {resolvedLabelPrefix} {durationText}
        </div>
      ) : null}
    </div>
  );
};

export default Video;
