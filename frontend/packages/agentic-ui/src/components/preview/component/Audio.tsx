/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
/** biome-ignore-all lint/a11y/useMediaCaption: captions are provided by upstream media when available */
"use client";

import { useConfig } from "../../config-provider";
import { FC, useEffect, useMemo, useRef, useState } from "react";

import { ReactComponent as VoiceIcon } from "../../../assets/richText/soundwave.svg";
import { useT } from "../../../i18n";

import audioGif from "../../../assets/richText/audio_playing.gif";

const audioGifSrc =
  (audioGif as unknown as { src?: string }).src ??
  (audioGif as unknown as string);

function formatDuration(seconds: number) {
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return "00:00";
  }

  const total = Math.floor(seconds);
  const minutes = Math.floor(total / 60);
  const secs = total % 60;

  return `${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

interface AudioProps {
  src?: string;
  title?: string;
  mime?: string;
  dragIgnore?: boolean;
}

const parseAudioMetaFromMime = (mime?: string) => {
  const m = (mime || "").toLowerCase();
  const rate = (() => {
    const mm = m.match(/\brate\s*=\s*(\d+)/);
    return mm ? Number(mm[1]) : undefined;
  })();
  const channels = (() => {
    const mm = m.match(/\bchannels\s*=\s*(\d+)/);
    return mm ? Number(mm[1]) : undefined;
  })();
  return {
    rate:
      Number.isFinite(rate) && (rate as number) > 0
        ? (rate as number)
        : undefined,
    channels:
      Number.isFinite(channels) && (channels as number) > 0
        ? (channels as number)
        : undefined,
  };
};

const isRiffWave = (buf: ArrayBuffer) => {
  if (buf.byteLength < 12) {
    return false;
  }
  const view = new DataView(buf);
  const cc = (o: number) =>
    String.fromCharCode(
      view.getUint8(o),
      view.getUint8(o + 1),
      view.getUint8(o + 2),
      view.getUint8(o + 3),
    );
  return cc(0) === "RIFF" && cc(8) === "WAVE";
};

const buildWavFromPcm16LE = (
  pcm: ArrayBuffer,
  opts: { sampleRate: number; channels: number },
) => {
  const bytesPerSample = 2;
  const blockAlign = opts.channels * bytesPerSample;
  const byteRate = opts.sampleRate * blockAlign;
  const dataSize = pcm.byteLength;

  const header = new ArrayBuffer(44);
  const view = new DataView(header);
  const writeFourCC = (o: number, s: string) => {
    view.setUint8(o, s.charCodeAt(0));
    view.setUint8(o + 1, s.charCodeAt(1));
    view.setUint8(o + 2, s.charCodeAt(2));
    view.setUint8(o + 3, s.charCodeAt(3));
  };

  writeFourCC(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeFourCC(8, "WAVE");

  writeFourCC(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, opts.channels, true);
  view.setUint32(24, opts.sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);

  writeFourCC(36, "data");
  view.setUint32(40, dataSize, true);

  return new Blob([header, pcm], { type: "audio/wav" });
};

const Audio: FC<AudioProps> = ({ src, title, mime, dragIgnore }) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("preview");

  const t = useT("preview");
  const resolvedTitle = title ?? t("audio.defaultTitle");
  const audioRef = useRef<HTMLAudioElement>(null);
  const [duration, setDuration] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [playSrc, setPlaySrc] = useState<string>(src || "");
  const objectUrlRef = useRef<string | null>(null);

  useEffect(() => {
    setDuration(0);
    setCurrentTime(0);
    setIsPlaying(false);

    const el = audioRef.current;
    if (!el) {
      return;
    }

    const nextSrc = src || "";
    setPlaySrc(nextSrc);

    if (objectUrlRef.current) {
      try {
        URL.revokeObjectURL(objectUrlRef.current);
      } catch {
        // ignore
      }
      objectUrlRef.current = null;
    }

    const controller = new AbortController();
    let cancelled = false;

    const handleLoadedMetadata = () => {
      const next = Number.isFinite(el.duration) ? el.duration : 0;
      setDuration(next);
      setCurrentTime(Number.isFinite(el.currentTime) ? el.currentTime : 0);
    };

    const handleTimeUpdate = () => {
      setCurrentTime(Number.isFinite(el.currentTime) ? el.currentTime : 0);
    };

    const handlePlay = () => {
      setIsPlaying(true);
      handleTimeUpdate();
    };

    const handlePause = () => {
      setIsPlaying(false);
      handleTimeUpdate();
    };

    const handleEnded = () => {
      setIsPlaying(false);
      handleTimeUpdate();
    };

    el.addEventListener("loadedmetadata", handleLoadedMetadata);
    el.addEventListener("timeupdate", handleTimeUpdate);
    el.addEventListener("play", handlePlay);
    el.addEventListener("pause", handlePause);
    el.addEventListener("ended", handleEnded);

    const normalizedMime = (mime || "").toLowerCase();
    const maybePcmFromExt = (() => {
      const lower = nextSrc?.toLowerCase();
      if (!lower) return false;
      const beforeQuery = lower.split("?")[0] ?? "";
      const beforeHash = beforeQuery.split("#")[0] ?? "";
      return beforeHash.endsWith(".pcm");
    })();
    const maybePcm =
      normalizedMime.includes("audio/pcm") ||
      normalizedMime.includes("audio/l16") ||
      maybePcmFromExt;

    if (maybePcm && nextSrc) {
      const { rate, channels } = parseAudioMetaFromMime(normalizedMime);
      const sampleRate = rate ?? 16000;
      const numChannels = channels ?? 1;

      void (async () => {
        try {
          const res = await fetch(nextSrc, { signal: controller.signal });
          const buf = await res.arrayBuffer();

          if (cancelled) {
            return;
          }

          if (isRiffWave(buf)) {
            setPlaySrc(nextSrc);
            return;
          }

          const wavBlob = buildWavFromPcm16LE(buf, {
            sampleRate,
            channels: numChannels,
          });
          const url = URL.createObjectURL(wavBlob);
          objectUrlRef.current = url;
          setPlaySrc(url);
        } catch {
          if (!cancelled) {
            setPlaySrc(nextSrc);
          }
        }
      })();
    }

    return () => {
      cancelled = true;
      controller.abort();

      el.pause();
      el.currentTime = 0;
      el.removeEventListener("loadedmetadata", handleLoadedMetadata);
      el.removeEventListener("timeupdate", handleTimeUpdate);
      el.removeEventListener("play", handlePlay);
      el.removeEventListener("pause", handlePause);
      el.removeEventListener("ended", handleEnded);

      if (objectUrlRef.current) {
        try {
          URL.revokeObjectURL(objectUrlRef.current);
        } catch {
          // ignore
        }
        objectUrlRef.current = null;
      }
    };
  }, [src, mime]);

  const durationText = useMemo(() => {
    const base = Math.max(0, Math.floor(duration));
    if (base <= 0) {
      return "00:00";
    }

    const shouldCountdown = isPlaying || currentTime > 0;
    if (!shouldCountdown) {
      return formatDuration(base);
    }

    const remaining = Math.max(0, Math.ceil(base - currentTime));
    return formatDuration(remaining);
  }, [currentTime, duration, isPlaying]);

  const toggle = async () => {
    const el = audioRef.current;
    if (!el) {
      return;
    }

    if (el.paused) {
      try {
        await el.play();
      } catch {
        // ignore
      }
      return;
    }

    el.pause();
  };

  return (
    <div
      className={`${prefixCls}-component-audio-1`}
      data-drag-ignore={dragIgnore ? "true" : undefined}
    >
      <div
        className={`${prefixCls}-component-audio-2`}
        data-drag-ignore={dragIgnore ? "true" : undefined}
      >
        <div
          className={`${prefixCls}-component-audio-3`}
          data-drag-ignore={dragIgnore ? "true" : undefined}
          onClick={(e) => {
            e.stopPropagation();
            toggle();
          }}
        >
          {isPlaying ? (
            <img
              src={audioGifSrc}
              alt={t("audio.gifAlt")}
              className={`${prefixCls}-component-audio-4`}
            />
          ) : (
            <VoiceIcon className={`${prefixCls}-component-audio-5`} />
          )}
        </div>
        <div
          className={`${prefixCls}-component-audio-6`}
          data-drag-ignore={dragIgnore ? "true" : undefined}
        >
          {resolvedTitle}
        </div>
        <div
          className={`${prefixCls}-component-audio-7`}
          data-drag-ignore={dragIgnore ? "true" : undefined}
        >
          {durationText}
        </div>
        <audio
          ref={audioRef}
          className={`${prefixCls}-component-audio-8`}
          data-drag-ignore={dragIgnore ? "true" : undefined}
          src={playSrc}
          preload="metadata"
          autoPlay
        />
      </div>
    </div>
  );
};

export default Audio;
