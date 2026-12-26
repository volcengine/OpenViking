/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

export interface SmoothOnUpdateParams {
  /** The text currently exposed to the renderer after smoothing is applied. */
  text: string;
  /** The current smoothing speed in characters per second. */
  speed: number;
}

export interface SmoothOnTextBreakParams {
  /** The previous full source text before a non-prefix update arrived. */
  prevText: string;
  /** The latest full source text after the break update. */
  currentText: string;
}

export interface SmoothOptions {
  /** Enables smoothing explicitly when passing the object form. */
  enable?: boolean;
  /** Skips initial smoothing when the first payload exceeds this size. */
  maxFirstTextSmoothSize?: number;
  /** Continues smoothing appended text even after the first full render. */
  trailingSmooth?: boolean;
  /** Temporarily pauses cursor advancement without discarding buffered text. */
  pause?: boolean;
  /** Called after the smoothing cursor reaches the end of the current text. */
  onSmoothFinished?: () => void;
  /** Called whenever the rendered smoothed text or speed changes. */
  onUpdate?: (params: SmoothOnUpdateParams) => void;
  /** Called when a new text update is not a prefix of the previous text. */
  onTextBreak?: (params: SmoothOnTextBreakParams) => void;
  /** Maximum smoothing speed in characters per second. */
  maxSpeed?: number;
  /** Target buffered character count used by the acceleration model. */
  expectedBufferSize?: number;
  /** Acceleration factor that controls how quickly speed catches up to buffer size. */
  elasticCoefficient?: number;
  /** Interval tick duration in milliseconds. */
  tickDuration?: number;
  /** Initial smoothing speed in characters per second. */
  initialSpeed?: number;
  /** Controls where the cursor restarts after a non-prefix text break. */
  breakMode?: "prefix" | "end" | "start";
}

export interface UseSmoothTextReturnValue {
  /** The text currently visible after smoothing has been applied. */
  text: string;
  /** Immediately advances the smoothing cursor to the end of the current text. */
  flushCursor: () => void;
}

type ResolvedSmoothOptions = Required<
  Omit<SmoothOptions, "onSmoothFinished" | "onUpdate" | "onTextBreak">
> &
  Pick<SmoothOptions, "onSmoothFinished" | "onUpdate" | "onTextBreak">;

const DEFAULT_OPTIONS: ResolvedSmoothOptions = {
  enable: false,
  maxFirstTextSmoothSize: Number.POSITIVE_INFINITY,
  trailingSmooth: false,
  pause: false,
  maxSpeed: Number.POSITIVE_INFINITY,
  expectedBufferSize: 15,
  elasticCoefficient: 1 / 700 / 1000,
  tickDuration: (1000 / 60) * 2,
  initialSpeed: 20 / 1000,
  breakMode: "prefix",
};

const getCommonPrefixLength = (left: string, right: string) => {
  let index = 0;
  while (
    index < left.length &&
    index < right.length &&
    left[index] === right[index]
  ) {
    index += 1;
  }
  return index;
};

/**
 * Smooths streaming text updates before they are rendered.
 *
 * @param text The latest full source text.
 * @param smooth Enables smoothing or customizes smoothing behavior.
 */
export const useSmoothText = (
  text: string,
  smooth: boolean | SmoothOptions = false,
): UseSmoothTextReturnValue => {
  // Extract callbacks into refs so they don't break the options memo when
  // callers pass new function references on every render.
  const onSmoothFinishedRef =
    useRef<SmoothOptions["onSmoothFinished"]>(undefined);
  const onUpdateRef = useRef<SmoothOptions["onUpdate"]>(undefined);
  const onTextBreakRef = useRef<SmoothOptions["onTextBreak"]>(undefined);

  const rawOptions =
    typeof smooth === "boolean" ? (smooth ? { enable: smooth } : {}) : smooth;

  onSmoothFinishedRef.current = rawOptions.onSmoothFinished;
  onUpdateRef.current = rawOptions.onUpdate;
  onTextBreakRef.current = rawOptions.onTextBreak;

  // Memo only on the non-callback scalar fields to stay stable when callers
  // pass a new object literal containing the same values.
  // biome-ignore lint/correctness/useExhaustiveDependencies: callbacks are routed through refs and the scalar fields are listed explicitly below
  const options = useMemo<ResolvedSmoothOptions>(() => {
    const {
      onSmoothFinished: _a,
      onUpdate: _b,
      onTextBreak: _c,
      ...rest
    } = rawOptions;
    return {
      ...DEFAULT_OPTIONS,
      ...rest,
      // Route through refs so that callers can change callbacks without
      // invalidating the memo or triggering extra effect runs.
      get onSmoothFinished() {
        return onSmoothFinishedRef.current;
      },
      get onUpdate() {
        return onUpdateRef.current;
      },
      get onTextBreak() {
        return onTextBreakRef.current;
      },
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    rawOptions.enable,
    rawOptions.maxFirstTextSmoothSize,
    rawOptions.trailingSmooth,
    rawOptions.pause,
    rawOptions.maxSpeed,
    rawOptions.expectedBufferSize,
    rawOptions.elasticCoefficient,
    rawOptions.tickDuration,
    rawOptions.initialSpeed,
    rawOptions.breakMode,
  ]);

  const prevTextRef = useRef<string | undefined>(undefined);
  const speedRef = useRef(options.initialSpeed);
  const [cursor, setCursor] = useState(() =>
    text.length <= options.maxFirstTextSmoothSize ? 1 : text.length,
  );

  const running =
    options.enable ||
    (options.trailingSmooth &&
      cursor < text.length &&
      prevTextRef.current !== undefined);

  useEffect(() => {
    const prev = prevTextRef.current;
    if (prev && !text.startsWith(prev)) {
      options.onTextBreak?.({ prevText: prev, currentText: text });
      speedRef.current = options.initialSpeed;

      if (options.breakMode === "start") {
        setCursor(0);
      } else if (options.breakMode === "end") {
        setCursor(Math.max(text.length - 1, 0));
      } else {
        setCursor(Math.max(getCommonPrefixLength(prev, text), 1));
      }
    }

    prevTextRef.current = text;
  }, [text, options]);

  useEffect(() => {
    if (!running || options.pause) {
      if (!options.enable && cursor >= text.length) {
        options.onSmoothFinished?.();
      }
      return;
    }

    const timer = window.setInterval(() => {
      setCursor((current) => {
        if (current >= text.length) {
          return text.length;
        }

        const desired = Math.max(text.length, options.expectedBufferSize * 2);
        const buffer = desired - current;
        const acceleration =
          options.elasticCoefficient * (buffer - options.expectedBufferSize);

        speedRef.current = Math.min(
          Math.max(0, speedRef.current + options.tickDuration * acceleration),
          options.maxSpeed / 1000,
        );

        return Math.min(
          text.length,
          current + speedRef.current * options.tickDuration,
        );
      });
    }, options.tickDuration);

    return () => window.clearInterval(timer);
  }, [cursor, options, running, text.length]);

  const displayText = running ? text.slice(0, Math.floor(cursor)) : text;

  useEffect(() => {
    options.onUpdate?.({
      text: displayText,
      speed: speedRef.current * 1000,
    });
  }, [displayText, options]);

  const flushCursor = useCallback(() => {
    setCursor(text.length);
  }, [text.length]);

  return {
    text: displayText,
    flushCursor,
  };
};
