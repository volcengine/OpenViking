/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";
import { useConfig } from "../../../config-provider";

import cn from "clsx";
import { AudioLines, Mic, MicOff, X } from "lucide-react";
import {
  type CSSProperties,
  type ReactNode,
  type RefObject,
  useLayoutEffect,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { useT } from "../../../../i18n";
import { SenderVoiceInputControl } from "../VoiceInput";
import { RealtimeVoiceOrb } from "./RealtimeVoiceOrb";
import type {
  SenderRealtimeVoiceController,
  SenderVoiceController,
} from "./interface";

function RealtimeVoiceVisualizer({
  compact = false,
  realtime,
}: {
  compact?: boolean;
  realtime: SenderRealtimeVoiceController;
}) {
  return (
    <RealtimeVoiceOrb
      compact={compact}
      inputLevel={realtime.inputLevel}
      phase={realtime.phase}
    />
  );
}

function RealtimeVoiceCallControls({
  realtime,
}: {
  realtime: SenderRealtimeVoiceController;
}) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const t = useT("senderVoice");
  return (
    <>
      <button
        aria-label={
          realtime.microphoneMuted ? t("unmuteMicrophone") : t("muteMicrophone")
        }
        className={`${prefixCls}-voice-circle-button`}
        onClick={() =>
          realtime.actions.setMicrophoneMuted(!realtime.microphoneMuted)
        }
        title={
          realtime.microphoneMuted ? t("unmuteMicrophone") : t("muteMicrophone")
        }
        type="button"
      >
        {realtime.microphoneMuted ? (
          <MicOff aria-hidden="true" size={17} />
        ) : (
          <Mic aria-hidden="true" size={17} />
        )}
      </button>
      <button
        aria-label={t("endRealtime")}
        className={`${prefixCls}-voice-circle-button is-close`}
        onClick={() => void realtime.actions.close()}
        title={t("endRealtime")}
        type="button"
      >
        <X aria-hidden="true" size={18} />
      </button>
    </>
  );
}

export function SenderVoiceActions({
  controller,
  controlsAnchorRef,
  sendButton,
  sendDisabled = false,
}: {
  controller: SenderVoiceController;
  controlsAnchorRef: RefObject<HTMLSpanElement | null>;
  sendButton: ReactNode;
  sendDisabled?: boolean;
}) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const t = useT("senderVoice");
  const { dictation, realtime } = controller;
  const realtimeActive = realtime?.presentation !== "off";
  const dictationActive =
    dictation?.state.status === "starting" ||
    dictation?.state.status === "recording";

  if (realtime && realtimeActive) {
    return (
      <div className={`${prefixCls}-voice-actions`}>
        {!sendDisabled ? (
          <span className={`${prefixCls}-voice-send-button`}>{sendButton}</span>
        ) : null}
        {realtime.presentation === "transcript" ? (
          <RealtimeVoiceCallControls realtime={realtime} />
        ) : (
          <span
            aria-hidden="true"
            className={`${prefixCls}-voice-controls-anchor`}
            ref={controlsAnchorRef}
          />
        )}
      </div>
    );
  }

  return (
    <div className={`${prefixCls}-voice-actions`}>
      {dictation ? (
        <div className={`${prefixCls}-voice-dictation`}>
          <SenderVoiceInputControl
            disabled={dictation.disabled}
            mode={dictation.mode}
            onStart={dictation.actions.start}
            session={dictation}
            widthClassName={dictation.widthClassName}
          />
        </div>
      ) : null}
      {realtime && !dictationActive ? (
        <button
          aria-label={t("startRealtime")}
          className={`${prefixCls}-voice-realtime-button`}
          disabled={realtime.disabled}
          onClick={() => void realtime.actions.start()}
          title={t("startRealtime")}
          type="button"
        >
          <AudioLines aria-hidden="true" size={17} />
          <span>{t("realtimeLabel")}</span>
        </button>
      ) : null}
      <span className={`${prefixCls}-voice-send-button`}>{sendButton}</span>
    </div>
  );
}

interface VoiceControlsPosition {
  height: number;
  left: number;
  top: number;
  width: number;
}

function useVoiceControlsPosition(
  anchorRef: RefObject<HTMLSpanElement | null>,
  active: boolean,
  portalContainer?: HTMLElement | null,
) {
  const [position, setPosition] = useState<VoiceControlsPosition>();

  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    if (!active || !anchor) {
      setPosition(undefined);
      return;
    }

    const updatePosition = () => {
      const rect = anchor.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        setPosition(undefined);
        return;
      }
      const containerRect = portalContainer?.getBoundingClientRect();
      const nextPosition = {
        height: rect.height,
        left:
          rect.left -
          (containerRect?.left ?? 0) +
          (portalContainer?.scrollLeft ?? 0),
        top:
          rect.top -
          (containerRect?.top ?? 0) +
          (portalContainer?.scrollTop ?? 0),
        width: rect.width,
      };
      setPosition((current) =>
        current &&
        current.height === nextPosition.height &&
        current.left === nextPosition.left &&
        current.top === nextPosition.top &&
        current.width === nextPosition.width
          ? current
          : nextPosition,
      );
    };

    updatePosition();
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(updatePosition);
    observer?.observe(anchor);
    if (portalContainer) observer?.observe(portalContainer);
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [active, anchorRef, portalContainer]);

  return position
    ? ({
        height: position.height,
        left: position.left,
        top: position.top,
        width: position.width,
      } satisfies CSSProperties)
    : undefined;
}

export function SenderVoicePortal({
  controller,
  controlsAnchorRef,
  portalContainer,
}: {
  controller: SenderVoiceController;
  controlsAnchorRef: RefObject<HTMLSpanElement | null>;
  portalContainer?: HTMLElement | null;
}) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const t = useT("senderVoice");
  const realtime = controller.realtime;
  const contained = portalContainer !== undefined;
  const controlsStyle = useVoiceControlsPosition(
    controlsAnchorRef,
    realtime?.presentation === "immersive",
    portalContainer,
  );
  if (
    typeof document === "undefined" ||
    !realtime ||
    realtime.presentation === "off" ||
    (contained && !portalContainer)
  ) {
    return null;
  }

  const phaseLabel = t(`phase.${realtime.phase}`);
  const content =
    realtime.presentation === "immersive" ? (
      <>
        <div
          className={cn(
            `${prefixCls}-voice-portal is-immersive`,
            contained && "is-contained",
          )}
        >
          <button
            aria-label={t("showTranscript")}
            className={`${prefixCls}-voice-visualizer-button is-large`}
            onClick={() => realtime.actions.setPresentation("transcript")}
            type="button"
          >
            <RealtimeVoiceVisualizer realtime={realtime} />
          </button>
          <div className={`${prefixCls}-voice-status`} role="status">
            <strong>{phaseLabel}</strong>
            {realtime.error ? <span>{realtime.error.message}</span> : null}
          </div>
        </div>
        <div
          aria-label={t("realtimeLabel")}
          className={cn(
            `${prefixCls}-voice-portal-controls`,
            contained && "is-contained",
          )}
          role="group"
          style={controlsStyle}
        >
          <RealtimeVoiceCallControls realtime={realtime} />
        </div>
      </>
    ) : (
      <button
        aria-label={t("showImmersive")}
        className={cn(
          `${prefixCls}-voice-visualizer-button is-small`,
          contained && "is-contained",
        )}
        onClick={() => realtime.actions.setPresentation("immersive")}
        type="button"
      >
        <RealtimeVoiceVisualizer compact realtime={realtime} />
      </button>
    );

  return createPortal(
    content,
    agenticConfig.getPopupContainer(undefined, portalContainer ?? undefined),
  );
}

export { useSenderVoice } from "./useSenderVoice";
export type {
  VoiceTranscriptUpdate,
  SenderVoiceChatEntry,
  SenderRealtimeVoiceController,
  SenderRealtimeVoiceOptions,
  SenderVoiceChatMessage,
  SenderVoiceChatSession,
  SenderVoiceController,
  SenderVoiceDictationController,
  SenderVoiceDictationOptions,
  SenderVoiceEditorInstance,
  SenderVoicePresentation,
  UseSenderVoiceOptions,
} from "./interface";
