/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";
import { useConfig } from "../../../config-provider";

import clsx from "clsx";
import { Mic, Square, X } from "lucide-react";
import {
  useEffect,
  useMemo,
  useRef,
  type ButtonHTMLAttributes,
  type ReactNode,
} from "react";
import { useVolcSpeechToText } from "./useVolcSpeechToText";
import { useT } from "../../../../i18n";
import type {
  SenderVoiceDisplayMode,
  SenderVoiceInputError,
  SenderVoiceInputSlotProps,
} from "./interface";

import {
  buildVolcAsrWsUrl,
  DEFAULT_VOLC_ASR_RESOURCE_ID,
} from "../../../../voice/index.js";
export {
  buildVolcAsrWsUrl,
  DEFAULT_VOLC_ASR_RESOURCE_ID,
} from "../../../../voice/index.js";

const WAVEFORM_MIN_ACTIVE_HEIGHT = 8;
const WAVEFORM_MAX_ACTIVE_HEIGHT = 24;
const WAVEFORM_MIN_IDLE_HEIGHT = 5;
const WAVEFORM_MAX_IDLE_HEIGHT = 11;

const formatDuration = (durationSeconds: number) => {
  const minutes = Math.floor(durationSeconds / 60);
  const seconds = durationSeconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
};

const clampWaveformLevel = (value: number) => {
  return Math.min(Math.max(value, 0), 1);
};

const getIdleWaveformHeight = (index: number, count: number) => {
  const safeCount = Math.max(1, count - 1);
  const phase = (index / safeCount) * Math.PI * 2.75;
  const amplitude = (Math.sin(phase) + 1) / 2;

  return Math.round(
    WAVEFORM_MIN_IDLE_HEIGHT +
      amplitude * (WAVEFORM_MAX_IDLE_HEIGHT - WAVEFORM_MIN_IDLE_HEIGHT),
  );
};

const VoiceIconButton = (props: ButtonHTMLAttributes<HTMLButtonElement>) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const { className, children, type = "button", ...restProps } = props;

  return (
    <button
      type={type}
      className={clsx(`${prefixCls}-component-voice-input-index-2`, className)}
      {...restProps}
    >
      {children}
    </button>
  );
};

const VoiceActionButton = (props: {
  icon: ReactNode;
  onClick: () => void;
  tone?: "default" | "danger";
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const { icon, onClick, tone = "default" } = props;

  return (
    <button
      type="button"
      onClick={onClick}
      className={clsx(
        `${prefixCls}-component-voice-input-index-3`,
        tone === "danger"
          ? `${prefixCls}-component-voice-input-index-4`
          : `${prefixCls}-component-voice-input-index-5`,
      )}
    >
      {icon}
    </button>
  );
};

export const VoiceWaveform = (props: {
  bars: number[];
  className?: string;
  activeClassName?: string;
  strongClassName?: string;
  idleClassName?: string;
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const {
    bars,
    className,
    activeClassName = `${prefixCls}-component-voice-input-index-6`,
    strongClassName = `${prefixCls}-component-voice-input-index-7`,
    idleClassName = `${prefixCls}-component-voice-input-index-8`,
  } = props;
  const displayBars = useMemo(() => {
    return bars.map((barLevel, index, allBars) => {
      const prevLevel = allBars[index - 1] ?? barLevel;
      const nextLevel = allBars[index + 1] ?? barLevel;
      const recency = (index + 1) / Math.max(1, allBars.length);
      const texture = 0.82 + ((Math.sin(index * 0.9) + 1) / 2) * 0.28;
      // 连续细柱效果，先对相邻采样做一次平滑
      const smoothedLevel = clampWaveformLevel(
        prevLevel * 0.22 + barLevel * 0.56 + nextLevel * 0.22,
      );
      const boostedLevel = smoothedLevel > 0 ? smoothedLevel ** 0.58 : 0;
      const isActive = smoothedLevel > 0.02;
      const edgeDistance = Math.min(index, allBars.length - 1 - index);
      const edgeFade = clampWaveformLevel((edgeDistance + 1) / 7);
      const visualLevel = clampWaveformLevel(boostedLevel * texture);

      return {
        height: isActive
          ? Math.round(
              WAVEFORM_MIN_ACTIVE_HEIGHT +
                visualLevel *
                  (WAVEFORM_MAX_ACTIVE_HEIGHT - WAVEFORM_MIN_ACTIVE_HEIGHT),
            )
          : getIdleWaveformHeight(index, allBars.length),
        isActive,
        isStrong: visualLevel + recency * 0.14 > 0.72,
        opacity: isActive
          ? 0.44 + visualLevel * 0.36 + recency * 0.18
          : 0.18 + edgeFade * 0.18,
      };
    });
  }, [bars]);

  return (
    <div
      className={clsx(`${prefixCls}-component-voice-input-index-9`, className)}
    >
      {displayBars.map((bar, index) => {
        return (
          <span
            key={index}
            // 波形高度直接来源于实时麦克风频谱，这里在渲染层做平滑和增益，保证弱语音也能被感知。
            style={{ height: bar.height, opacity: bar.opacity }}
            className={clsx(
              `${prefixCls}-component-voice-input-index-10`,
              bar.isActive
                ? bar.isStrong
                  ? strongClassName
                  : activeClassName
                : idleClassName,
            )}
          />
        );
      })}
    </div>
  );
};

const VoiceTranscriptTicker = (props: { transcript: string }) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const { transcript } = props;
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) {
      return;
    }

    void transcript;
    container.scrollLeft = container.scrollWidth;
  }, [transcript]);

  return (
    <div
      ref={containerRef}
      className={`${prefixCls}-component-voice-input-index-11`}
    >
      <div className={`${prefixCls}-component-voice-input-index-12`}>
        {transcript}
      </div>
    </div>
  );
};

const VoiceInlineStatus = (props: {
  widthClassName: string;
  icon: ReactNode;
  text: string;
  retryLabel?: string;
  onRetry?: () => void;
  onDismiss?: () => void;
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const { widthClassName, icon, text, retryLabel, onRetry, onDismiss } = props;

  return (
    <div
      className={clsx(
        `${prefixCls}-component-voice-input-index-13`,
        widthClassName,
      )}
    >
      <span className={`${prefixCls}-component-voice-input-index-14`}>
        {icon}
      </span>
      <span className={`${prefixCls}-component-voice-input-index-15`}>
        {text}
      </span>
      {retryLabel && onRetry ? (
        <button
          type="button"
          onClick={onRetry}
          className={`${prefixCls}-component-voice-input-index-16`}
        >
          {retryLabel}
        </button>
      ) : (
        <span />
      )}
      {onDismiss ? (
        <VoiceActionButton
          icon={<X className={`${prefixCls}-component-voice-input-index-17`} />}
          onClick={onDismiss}
        />
      ) : (
        <span />
      )}
    </div>
  );
};

const VoiceCapsuleShell = (props: {
  widthClassName: string;
  leading: ReactNode;
  content: ReactNode;
  durationText: string;
  trailing: ReactNode;
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const { widthClassName, leading, content, durationText, trailing } = props;

  return (
    <div
      className={clsx(
        `${prefixCls}-component-voice-input-index-18`,
        widthClassName,
      )}
    >
      <div className={`${prefixCls}-component-voice-input-index-19`}>
        {leading}
      </div>
      <div className={`${prefixCls}-component-voice-input-index-20`}>
        {content}
      </div>
      <span className={`${prefixCls}-component-voice-input-index-21`}>
        {durationText}
      </span>
      <div className={`${prefixCls}-component-voice-input-index-22`}>
        {trailing}
      </div>
    </div>
  );
};

export type SenderVoiceInputControlProps = {
  disabled?: boolean;
  mode: SenderVoiceDisplayMode;
  session: Pick<ReturnType<typeof useVolcSpeechToText>, "actions" | "state">;
  widthClassName?: string;
  onStart?: () => void | Promise<void>;
};

export const SenderVoiceInputControl = (
  props: SenderVoiceInputControlProps,
) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const t = useT("voiceInput");
  const {
    disabled = false,
    mode,
    session,
    widthClassName = `${prefixCls}-component-voice-input-index-1`,
    onStart,
  } = props;
  const { state, actions } = session;

  if (state.status === "error") {
    return (
      <VoiceInlineStatus
        widthClassName={widthClassName}
        icon={<X className={`${prefixCls}-component-voice-input-index-23`} />}
        text={state.errorMessage}
        retryLabel={t("retryLabel")}
        onRetry={actions.retry}
        onDismiss={actions.dismiss}
      />
    );
  }

  if (state.status === "idle") {
    return (
      <VoiceIconButton
        disabled={disabled}
        onClick={() => void (onStart ?? actions.start)()}
      >
        <Mic className={`${prefixCls}-component-voice-input-index-24`} />
      </VoiceIconButton>
    );
  }

  const transcript =
    state.interimTranscript ||
    (state.status === "starting" ? t("connecting") : t("recognizing"));
  const content =
    mode === "visual" && state.status === "recording" ? (
      <VoiceWaveform bars={state.visualBars} />
    ) : (
      <div className={`${prefixCls}-component-voice-input-index-25`}>
        <VoiceTranscriptTicker transcript={transcript} />
      </div>
    );

  return (
    <VoiceCapsuleShell
      widthClassName={widthClassName}
      leading={
        <VoiceActionButton
          icon={<X className={`${prefixCls}-component-voice-input-index-26`} />}
          onClick={() => void actions.cancel()}
        />
      }
      content={
        <div className={`${prefixCls}-component-voice-input-index-27`}>
          <div className={`${prefixCls}-component-voice-input-index-28`}>
            {content}
          </div>
        </div>
      }
      durationText={formatDuration(state.durationSeconds)}
      trailing={
        <VoiceActionButton
          icon={
            <Square className={`${prefixCls}-component-voice-input-index-29`} />
          }
          onClick={() => void actions.stop()}
          tone="danger"
        />
      }
    />
  );
};

export const SenderVoiceInputSlot = (props: SenderVoiceInputSlotProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const t = useT("voiceInput");
  const {
    senderRef,
    mode,
    apiKey = "",
    serviceUrl,
    resourceId = DEFAULT_VOLC_ASR_RESOURCE_ID,
    language = "zh-CN",
    widthClassName = `${prefixCls}-component-voice-input-index-1`,
    onError,
  } = props;
  const resolvedServiceUrl = useMemo(() => {
    if (serviceUrl?.trim()) {
      return serviceUrl.trim();
    }

    return buildVolcAsrWsUrl(apiKey, resourceId);
  }, [apiKey, resourceId, serviceUrl]);
  const session = useVolcSpeechToText(senderRef, {
    serviceUrl: resolvedServiceUrl,
    language,
    onError,
  });

  const handleStart = () => {
    if (!resolvedServiceUrl) {
      onError?.({
        code: "missing_config",
        message: t("missingConfig"),
        retryable: false,
      } satisfies SenderVoiceInputError);
      return;
    }

    void session.actions.start();
  };

  return (
    <SenderVoiceInputControl
      mode={mode}
      onStart={handleStart}
      session={session}
      widthClassName={widthClassName}
    />
  );
};

export { useVolcSpeechToText } from "./useVolcSpeechToText";
export type {
  SenderVoiceDisplayMode,
  SenderVoiceInputSlotProps,
} from "./interface";
