/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";
import { useConfig } from "../config-provider";

import clsx from "clsx";
import { some } from "lodash-es";
import { ArrowUp, AudioLines, Camera, Keyboard, Square } from "lucide-react";
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";

import RichTextArea from "./component/RichTextArea";
import type { RichTextAreaInstance } from "./component/RichTextArea/interface";
import type { RichTextValue } from "../rich-text-block/rich-text";
import { ERichTextType } from "../rich-text-block/rich-text";
import {
  buildVolcAsrWsUrl,
  DEFAULT_VOLC_ASR_RESOURCE_ID,
} from "./component/VoiceInput";
import { useVolcSpeechToText } from "./component/VoiceInput";
import type { SenderVoiceInputError } from "./component/VoiceInput/interface";
import type { SenderInstance } from "./interface";
import type { SenderMobileProps } from "./SenderMobile.interface";
import { useT } from "../../i18n";

export type {
  SenderMobileInputMode,
  SenderMobileProps,
} from "./SenderMobile.interface";

const DEFAULT_PLACEHOLDER_KEY = "placeholder";
const VOICE_CANCEL_THRESHOLD = 56;
const MOBILE_VOICE_BAR_COUNT = 25;
const MOBILE_VOICE_MIN_HEIGHT = 6;
const MOBILE_VOICE_MAX_HEIGHT = 28;
const MOBILE_VOICE_CANCEL_HEIGHT = 6;
const MOBILE_VOICE_HALF_BAR_COUNT = Math.floor(MOBILE_VOICE_BAR_COUNT / 2) + 1;

const clamp01 = (value: number) => Math.min(Math.max(value, 0), 1);

const sampleSeries = (levels: number[], count: number) => {
  if (!levels.length) {
    return Array.from({ length: count }, () => 0);
  }

  if (levels.length === 1) {
    return Array.from({ length: count }, () => levels[0] ?? 0);
  }

  return Array.from({ length: count }, (_, index) => {
    const position = (index / Math.max(1, count - 1)) * (levels.length - 1);
    const lowerIndex = Math.floor(position);
    const upperIndex = Math.min(levels.length - 1, lowerIndex + 1);
    const weight = position - lowerIndex;
    const lowerValue = levels[lowerIndex] ?? 0;
    const upperValue = levels[upperIndex] ?? lowerValue;

    return lowerValue * (1 - weight) + upperValue * weight;
  });
};

const normalizeDefaultContent = (
  defaultContent: SenderMobileProps["defaultContent"],
) => {
  if (Array.isArray(defaultContent)) {
    return defaultContent;
  }

  if (typeof defaultContent === "string" && defaultContent.trim()) {
    return [
      {
        type: ERichTextType.TEXT,
        text: defaultContent,
      },
    ] satisfies RichTextValue[];
  }

  return [] satisfies RichTextValue[];
};

const getPlainTextMetrics = (value: RichTextValue[]) => {
  let text = "";

  value.forEach((item) => {
    if (item.type === ERichTextType.TEXT) {
      text += item.text ?? "";
      return;
    }

    if (item.type === ERichTextType.HARD_BREAK) {
      text += "\n";
    }
  });

  const normalizedText = text.trim();
  const lineCount = normalizedText ? normalizedText.split("\n").length : 1;

  return {
    text,
    lineCount,
    hasMeaningfulContent: some(value, (item) => {
      if (item.type === ERichTextType.TEXT) {
        return !!item.text?.trim();
      }

      return item.type !== ERichTextType.HARD_BREAK;
    }),
  };
};

const createMobileVoiceWaveform = (
  levels: number[],
  isCancelIntent: boolean,
) => {
  const recentLevels = levels.slice(-10);
  const recentPeak = recentLevels.reduce(
    (max, value) => Math.max(max, value),
    0,
  );
  const recentAverage =
    recentLevels.reduce((total, value) => total + value, 0) /
    Math.max(1, recentLevels.length);
  const resampledLevels = sampleSeries(
    recentLevels,
    MOBILE_VOICE_HALF_BAR_COUNT,
  );
  const globalEnergy = clamp01(
    clamp01((recentPeak - 0.02) / 0.22) * 0.68 +
      clamp01((recentAverage - 0.014) / 0.14) * 0.32,
  );

  const halfBars = resampledLevels.map((level, index) => {
    const progress = index / Math.max(1, MOBILE_VOICE_HALF_BAR_COUNT - 1);
    const envelope = 0.16 + progress ** 0.82 * 0.84;
    const localEnergy = clamp01((level - 0.012) / 0.18);
    // 移动端语音态采用“中间更高、两侧更轻”的包络，同时让每根柱子保留最近几帧的局部起伏。
    const energy = clamp01(
      envelope * (0.14 + globalEnergy * 0.3 + localEnergy * 0.56),
    );
    const opacity = clamp01(0.22 + envelope * 0.22 + localEnergy * 0.4);

    return {
      height: isCancelIntent
        ? MOBILE_VOICE_CANCEL_HEIGHT
        : Math.round(
            MOBILE_VOICE_MIN_HEIGHT +
              energy * (MOBILE_VOICE_MAX_HEIGHT - MOBILE_VOICE_MIN_HEIGHT),
          ),
      opacity,
    };
  });

  return [...halfBars, ...halfBars.slice(0, -1).reverse()];
};

const MobileVoiceWaveform = (props: {
  levels: number[];
  isCancelIntent: boolean;
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const { levels, isCancelIntent } = props;
  const bars = useMemo(() => {
    return createMobileVoiceWaveform(levels, isCancelIntent);
  }, [isCancelIntent, levels]);

  return (
    <div className={`${prefixCls}-sender-mobile-1`}>
      {bars.map((bar, index) => {
        return (
          <span
            key={index}
            className={`${prefixCls}-sender-mobile-2`}
            style={{
              height: bar.height,
              opacity: bar.opacity,
            }}
          />
        );
      })}
    </div>
  );
};

const MobileIconButton = (props: {
  icon: ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  className?: string;
  title?: string;
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const { icon, onClick, disabled, className, title } = props;

  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={clsx(
        `${prefixCls}-sender-mobile-3`,
        disabled ? `${prefixCls}-sender-mobile-4` : "",
        className,
      )}
    >
      {icon}
    </button>
  );
};

const MobileCircleAction = (props: {
  tone?: "primary" | "ghost" | "danger";
  onClick?: () => void;
  disabled?: boolean;
  title?: string;
  children: ReactNode;
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const { tone = "ghost", onClick, disabled, title, children } = props;

  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={clsx(
        `${prefixCls}-sender-mobile-6`,
        tone === "primary" && `${prefixCls}-sender-mobile-7`,
        tone === "danger" && `${prefixCls}-sender-mobile-8`,
        tone === "ghost" && `${prefixCls}-sender-mobile-9`,
        disabled && `${prefixCls}-sender-mobile-10`,
      )}
    >
      {children}
    </button>
  );
};

const MobileVoiceIdleButton = (props: {
  onClick?: () => void;
  disabled?: boolean;
  title?: string;
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const { onClick, disabled, title } = props;

  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={clsx(
        `${prefixCls}-sender-mobile-11`,
        `${prefixCls}-sender-mobile-12`,
        disabled ? `${prefixCls}-sender-mobile-13` : "",
      )}
    >
      <AudioLines className={`${prefixCls}-sender-mobile-15`} />
    </button>
  );
};

export const SenderMobile = forwardRef<SenderInstance, SenderMobileProps>(
  (props, ref) => {
    const agenticConfig = useConfig();
    const prefixCls = agenticConfig.getPrefixCls("sender");

    const t = useT("senderMobile");
    const tVoice = useT("voiceInput");
    const {
      className,
      defaultInputMode = "text",
      defaultFocused = false,
      apiKey = "",
      serviceUrl,
      resourceId = DEFAULT_VOLC_ASR_RESOURCE_ID,
      language = "zh-CN",
      onError,
      voiceDisabled,
      showCamera = false,
      onCameraClick,
      sendDisabled,
      sending,
      onSend,
      onStop,
      defaultContent,
      onContentChange,
      placeholder,
      extensions,
      richTextAreaStyle,
      richTextAreaClassName,
      minRows = 1,
      maxRows = 4,
      lineHeight = 24,
      maxLength,
      onMaxLengthExceed,
      getTextCount,
      mentionConfig,
      slashCommandConfig,
      transformerJson2Value,
      onRemoveModeTag,
      onPaste,
      onPasteFile,
    } = props;
    const resolvedPlaceholder = placeholder ?? t(DEFAULT_PLACEHOLDER_KEY);
    const richTextAreaRef = useRef<RichTextAreaInstance>(null);
    const senderRef = useRef<SenderInstance | null>(null);
    const pointerStartYRef = useRef<number | null>(null);
    const cancelIntentRef = useRef(false);
    const pendingFocusRef = useRef(defaultFocused);
    const [editorValue, setEditorValue] = useState<RichTextValue[]>(
      normalizeDefaultContent(defaultContent),
    );
    const [inputMode, setInputMode] = useState(defaultInputMode);
    const [, setIsFocused] = useState(defaultFocused);
    const [isVoicePressing, setIsVoicePressing] = useState(false);
    const [isCancelIntent, setIsCancelIntent] = useState(false);

    const getValue = () => richTextAreaRef.current?.getValue() ?? [];
    const setValue: SenderInstance["setValue"] = (value) => {
      richTextAreaRef.current?.setValue(value);
    };
    const getEditor = () => richTextAreaRef.current?.getEditor() ?? null;
    const clearStack = () => richTextAreaRef.current?.clearStack();

    async function handleSend(e: Event) {
      if (sendDisabled) {
        return;
      }

      const content = getValue();
      await onSend?.(e, { content, params: {} });
    }

    senderRef.current = {
      getValue,
      setValue,
      getEditor,
      clearStack,
      submit: () => {
        void handleSend(new Event("submit"));
      },
    };

    useImperativeHandle(ref, () => {
      return senderRef.current as SenderInstance;
    });

    const resolvedServiceUrl = useMemo(() => {
      if (serviceUrl?.trim()) {
        return serviceUrl.trim();
      }

      return buildVolcAsrWsUrl(apiKey, resourceId);
    }, [apiKey, resourceId, serviceUrl]);

    const handleVoiceError: NonNullable<SenderMobileProps["onError"]> = (
      error,
    ) => {
      setIsVoicePressing(false);
      setIsCancelIntent(false);
      cancelIntentRef.current = false;
      pointerStartYRef.current = null;
      setInputMode("text");
      setIsFocused(false);
      onError?.(error);
    };

    const emitMissingConfigError = useCallback(() => {
      onError?.({
        code: "missing_config",
        message: tVoice("missingConfig"),
        retryable: false,
      } satisfies SenderVoiceInputError);
    }, [onError, tVoice]);

    const { state: voiceState, actions: voiceActions } = useVolcSpeechToText(
      senderRef,
      {
        serviceUrl: resolvedServiceUrl,
        language,
        onError: handleVoiceError,
      },
    );

    const metrics = useMemo(() => {
      return getPlainTextMetrics(editorValue);
    }, [editorValue]);
    const showVoiceOverlay =
      inputMode === "voice" &&
      (isVoicePressing ||
        voiceState.status === "starting" ||
        voiceState.status === "recording");
    const showPrimaryAction = metrics.hasMeaningfulContent || sending;

    const focusEditor = useCallback(() => {
      const editor = richTextAreaRef.current?.getEditor();
      if (!editor) {
        pendingFocusRef.current = true;
        return;
      }

      pendingFocusRef.current = false;
      editor.commands.focus("end");
    }, []);

    const handleEditorChange: NonNullable<
      SenderMobileProps["onContentChange"]
    > = (value) => {
      setEditorValue(value);
      onContentChange?.(value);
    };

    const handleSwitchToText = () => {
      if (
        voiceState.status === "starting" ||
        voiceState.status === "recording"
      ) {
        voiceActions.cancel();
      }

      setIsVoicePressing(false);
      setIsCancelIntent(false);
      cancelIntentRef.current = false;
      pointerStartYRef.current = null;
      setInputMode("text");
      focusEditor();
    };

    const finishVoiceGesture = useCallback(
      (shouldCancel: boolean) => {
        setIsVoicePressing(false);
        setIsCancelIntent(false);
        cancelIntentRef.current = false;
        pointerStartYRef.current = null;
        setInputMode("text");

        if (shouldCancel) {
          voiceActions.cancel();
          return;
        }

        voiceActions.stop();
      },
      [voiceActions],
    );

    const handleVoicePointerDown = (event: ReactPointerEvent<HTMLElement>) => {
      if (voiceDisabled) {
        return;
      }

      if (!resolvedServiceUrl) {
        emitMissingConfigError();
        return;
      }

      pointerStartYRef.current = event.clientY;
      cancelIntentRef.current = false;
      setIsCancelIntent(false);
      setIsVoicePressing(true);
      voiceActions.start();
    };

    useEffect(() => {
      if (!isVoicePressing) {
        return;
      }

      // 录音态绑定全局指针事件，保证手指滑出按钮后仍然能识别“上移取消”。
      const handlePointerMove = (event: PointerEvent) => {
        if (pointerStartYRef.current == null) {
          return;
        }

        const nextCancelIntent =
          pointerStartYRef.current - event.clientY > VOICE_CANCEL_THRESHOLD;
        cancelIntentRef.current = nextCancelIntent;
        setIsCancelIntent(nextCancelIntent);
      };

      const handlePointerUp = () => {
        finishVoiceGesture(cancelIntentRef.current);
      };

      window.addEventListener("pointermove", handlePointerMove);
      window.addEventListener("pointerup", handlePointerUp, { once: true });
      window.addEventListener("pointercancel", handlePointerUp, { once: true });

      return () => {
        window.removeEventListener("pointermove", handlePointerMove);
        window.removeEventListener("pointerup", handlePointerUp);
        window.removeEventListener("pointercancel", handlePointerUp);
      };
    }, [finishVoiceGesture, isVoicePressing]);

    useEffect(() => {
      const editor = richTextAreaRef.current?.getEditor();
      if (!editor) {
        return;
      }

      const handleFocus = () => {
        setIsFocused(true);
      };
      const handleBlur = () => {
        setIsFocused(false);
      };

      editor.on("focus", handleFocus);
      editor.on("blur", handleBlur);

      if (pendingFocusRef.current && inputMode === "text") {
        focusEditor();
      }

      return () => {
        editor.off("focus", handleFocus);
        editor.off("blur", handleBlur);
      };
    }, [focusEditor, inputMode]);

    useEffect(() => {
      if (voiceState.status === "error") {
        setInputMode("text");
        setIsFocused(false);
      }
    }, [voiceState.status]);

    useEffect(() => {
      setEditorValue(normalizeDefaultContent(defaultContent));
    }, [defaultContent]);

    const shellAction = showPrimaryAction ? (
      <MobileCircleAction
        tone={sending ? "danger" : "primary"}
        disabled={sendDisabled}
        title={sending ? t("stopTitle") : t("sendTitle")}
        onClick={() => {
          if (sending) {
            void onStop?.(new Event("stop"));
            return;
          }

          void handleSend(new Event("submit"));
        }}
      >
        {sending ? (
          <Square className={`${prefixCls}-sender-mobile-16`} />
        ) : (
          <ArrowUp className={`${prefixCls}-sender-mobile-17`} />
        )}
      </MobileCircleAction>
    ) : inputMode === "text" ? (
      <MobileVoiceIdleButton
        title={t("switchToVoiceTitle")}
        onClick={() => {
          if (!resolvedServiceUrl) {
            emitMissingConfigError();
            return;
          }

          setIsFocused(false);
          setInputMode("voice");
          richTextAreaRef.current?.getEditor()?.commands.blur();
        }}
        disabled={voiceDisabled}
      />
    ) : (
      <MobileIconButton
        title={t("switchToTextTitle")}
        icon={<Keyboard className={`${prefixCls}-sender-mobile-18`} />}
        onClick={handleSwitchToText}
        disabled={isVoicePressing}
      />
    );

    return (
      <div className={clsx(`${prefixCls}-mobile`, className)}>
        {showVoiceOverlay ? (
          <div className={`${prefixCls}-sender-mobile-19`}>
            <div
              className={clsx(
                `${prefixCls}-mobile-overlay`,
                `${prefixCls}-sender-mobile-20`,
              )}
            >
              <div
                className={clsx(
                  `${prefixCls}-sender-mobile-21`,
                  isCancelIntent
                    ? `${prefixCls}-sender-mobile-22`
                    : `${prefixCls}-sender-mobile-23`,
                )}
              >
                {isCancelIntent ? t("voiceCancelHint") : t("voiceSendHint")}
              </div>
              <div
                className={clsx(
                  `${prefixCls}-sender-mobile-24`,
                  isCancelIntent
                    ? `${prefixCls}-sender-mobile-25`
                    : `${prefixCls}-sender-mobile-26`,
                )}
              >
                <MobileVoiceWaveform
                  levels={voiceState.visualBars}
                  isCancelIntent={isCancelIntent}
                />
              </div>
            </div>
          </div>
        ) : (
          <div className={`${prefixCls}-sender-mobile-27`}>
            <div
              className={clsx(
                `${prefixCls}-mobile-shell`,
                `${prefixCls}-sender-mobile-28`,
              )}
            >
              {inputMode === "voice" ? (
                <>
                  <button
                    type="button"
                    onPointerDown={handleVoicePointerDown}
                    disabled={voiceDisabled}
                    className={clsx(
                      `${prefixCls}-sender-mobile-29`,
                      voiceDisabled && `${prefixCls}-sender-mobile-30`,
                    )}
                  >
                    {t("voicePressHold")}
                  </button>
                  {shellAction}
                </>
              ) : (
                <>
                  {/* 相机入口只有在宿主明确提供点击行为时才显示，避免展示无效按钮。 */}
                  {showCamera && onCameraClick ? (
                    <MobileIconButton
                      title={t("cameraTitle")}
                      icon={
                        <Camera className={`${prefixCls}-sender-mobile-31`} />
                      }
                      onClick={onCameraClick}
                    />
                  ) : null}
                  <div
                    onMouseDown={() => {
                      focusEditor();
                    }}
                    className={`${prefixCls}-sender-mobile-32`}
                  >
                    <RichTextArea
                      ref={richTextAreaRef}
                      style={richTextAreaStyle}
                      className={clsx(
                        `${prefixCls}-sender-mobile-33`,
                        richTextAreaClassName,
                      )}
                      minRows={minRows}
                      maxRows={maxRows}
                      lineHeight={lineHeight}
                      maxLength={maxLength}
                      onMaxLengthExceed={onMaxLengthExceed}
                      getTextCount={getTextCount}
                      defaultValue={defaultContent}
                      onChange={handleEditorChange}
                      placeholder={resolvedPlaceholder}
                      extensions={extensions}
                      mentionConfig={mentionConfig}
                      transformerJson2Value={transformerJson2Value}
                      handleSend={handleSend}
                      slashCommandConfig={slashCommandConfig}
                      onRemoveModeTag={onRemoveModeTag}
                      onPaste={onPaste}
                      onPasteFile={onPasteFile}
                    />
                  </div>
                  {shellAction}
                </>
              )}
            </div>
          </div>
        )}
      </div>
    );
  },
);

SenderMobile.displayName = "SenderMobile";
