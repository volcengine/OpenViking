/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useSpeechRecognition } from "../../../../voice/react.js";
import type {
  SpeechRecognitionActions,
  SpeechRecognitionState,
  UseSpeechRecognitionOptions,
} from "../../../../voice/index.js";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import {
  ERichTextType,
  type RichTextValue,
} from "../../../rich-text-block/rich-text";
import type { SenderInstance } from "../../interface";
import { useT } from "../../../../i18n";

export type VolcSpeechSessionState = SpeechRecognitionState & {
  draftBeforeRecording: RichTextValue[];
};
export type VolcSpeechActions = SpeechRecognitionActions;
type VolcSpeechOptions = Omit<
  UseSpeechRecognitionOptions,
  "onTranscript" | "formatError"
>;

const toTextValue = (text: string): RichTextValue[] => {
  if (!text.trim()) {
    return [];
  }

  return [
    {
      type: ERichTextType.TEXT,
      text,
    },
  ];
};

const appendTranscriptToDraft = (
  draftBeforeRecording: RichTextValue[],
  transcript: string,
) => {
  if (!transcript.trim()) {
    return draftBeforeRecording;
  }

  const lastItem = draftBeforeRecording.at(-1);
  const needsLeadingSpace =
    lastItem?.type === ERichTextType.TEXT &&
    !!lastItem.text &&
    !/\s$/.test(lastItem.text);
  const prefix = needsLeadingSpace ? " " : "";

  return [
    ...draftBeforeRecording,
    {
      type: ERichTextType.TEXT,
      text: `${prefix}${transcript}`,
    },
  ];
};

/** Sender adapter; transport, audio, and recognition live in the voice module. */
export const useVolcSpeechToText = (
  senderRef: RefObject<Pick<SenderInstance, "getValue" | "setValue"> | null>,
  options: VolcSpeechOptions,
) => {
  const t = useT("voiceInput");
  const translate = useMemo(() => {
    const map: Record<string, string> = {
      "语音识别连接已断开，请稍后重试。": t("errorDisconnected"),
      "语音识别服务连接超时，请检查网络代理或请求头扩展后重试。": t(
        "errorConnectionTimeout",
      ),
      "未识别到有效语音内容，请重试。": t("errorEmptyResult"),
      "麦克风权限被拒绝。": t("errorPermissionDenied"),
      "请先配置语音识别服务地址或 apiKey。": t("missingConfig"),
      "语音识别需要在安全上下文中运行（HTTPS 或 localhost）。":
        t("errorSecureContext"),
      "当前浏览器不支持麦克风采集。": t("errorMicNotSupported"),
      "当前浏览器不支持 Web Audio API。": t("errorWebAudio"),
      "当前浏览器不支持 Gzip 压缩流。": t("errorGzip"),
      "当前浏览器不支持 CompressionStream。": t("errorCompression"),
      "当前浏览器不支持 DecompressionStream。": t("errorDecompression"),
      "WebSocket 尚未建立连接。": t("errorWsNotConnected"),
    };
    return (message: string) => map[message] ?? message;
  }, [t]);
  const draftRef = useRef<RichTextValue[]>([]);
  const recordingRevisionRef = useRef(0);
  useEffect(
    () => () => {
      recordingRevisionRef.current += 1;
    },
    [],
  );
  const [draftBeforeRecording, setDraftBeforeRecording] = useState<
    RichTextValue[]
  >([]);
  const speech = useSpeechRecognition({
    ...options,
    formatError: translate,
    onTranscript: ({ text }) => {
      senderRef.current?.setValue(
        appendTranscriptToDraft(draftRef.current, text),
      );
    },
  });
  const statusRef = useRef(speech.state.status);
  statusRef.current = speech.state.status;
  const {
    start: startSpeech,
    stop: stopSpeech,
    cancel: cancelSpeech,
    dismiss: dismissSpeech,
  } = speech.actions;
  const captureDraft = useCallback(() => {
    const draft = senderRef.current?.getValue() ?? [];
    draftRef.current = draft;
    setDraftBeforeRecording(draft);
  }, [senderRef]);
  const start = useCallback(async () => {
    recordingRevisionRef.current += 1;
    captureDraft();
    await startSpeech();
  }, [captureDraft, startSpeech]);
  const cancel = useCallback(async () => {
    const revision = ++recordingRevisionRef.current;
    await cancelSpeech();
    if (revision === recordingRevisionRef.current) {
      senderRef.current?.setValue(draftRef.current);
    }
  }, [cancelSpeech, senderRef]);
  const stop = useCallback(async () => {
    recordingRevisionRef.current += 1;
    await stopSpeech();
  }, [stopSpeech]);
  const dismiss = useCallback(async () => {
    if (statusRef.current === "starting" || statusRef.current === "recording") {
      await cancel();
    } else {
      recordingRevisionRef.current += 1;
      captureDraft();
      await dismissSpeech();
    }
  }, [cancel, captureDraft, dismissSpeech]);
  const retry = useCallback(async () => {
    const revision = recordingRevisionRef.current + 1;
    await dismiss();
    if (revision === recordingRevisionRef.current) {
      await start();
    }
  }, [dismiss, start]);

  return {
    state: { ...speech.state, draftBeforeRecording },
    actions: {
      ...speech.actions,
      start,
      stop,
      cancel,
      dismiss,
      retry,
    } satisfies VolcSpeechActions,
    utils: { toTextValue },
  };
};
