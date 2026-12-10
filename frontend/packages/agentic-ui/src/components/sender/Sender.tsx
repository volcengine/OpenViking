/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";
import { useConfig } from "../config-provider";

import { Form } from "@arco-design/web-react";
import cn from "clsx";
import type { SenderInstance, SenderProps } from "./interface";

const { useForm } = Form;

import RichTextArea from "./component/RichTextArea";
import SendBtn from "./component/SendBtn";
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import type { RichTextAreaInstance } from "./component/RichTextArea/interface";
import SelectButton from "./component/SelectButton";
import { ToggleButton } from "./component/ToggleButton";
import ModeSelect from "./component/ModeSelect";
import ParamsConfig from "./component/ParamsConfig";
import { Helper } from "./component/Helper";
import QuoteReference from "./component/QuoteReference";
import { SenderVoiceInputSlot } from "./component/VoiceInput";
import { SenderMobile } from "./SenderMobile";
import {
  SenderVoiceActions,
  SenderVoicePortal,
  useSenderVoice,
} from "./component/Voice";
import { GlowBorder } from "./component/GlowBorder";
import StackUpload from "./component/StackUpload";
import SendMessageQueue from "./component/SendMessageQueue";

const HOLD_SPACE_TO_TALK_DELAY_MS = 300;
const isSpaceKey = (event: Pick<KeyboardEvent, "code" | "key">) =>
  event.code === "Space" || event.key === " ";

const Sender = function (props: SenderProps, ref: React.Ref<SenderInstance>) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const {
    formProps,
    className,
    renderHeader,
    renderBody,
    renderFooter,
    defaultContent,
    onContentChange,
    onSend,
    onStop,
    sendDisabled,
    sendTip,
    renderSubmit,
    sending,
    glow,
    richTextAreaProps,
    voice,
    voicePortalContainer,
    holdSpaceToTalk = false,
  } = props;

  const [form] = useForm(formProps?.form);
  const richTextAreaRef = useRef<RichTextAreaInstance>(null);
  const voiceControlsAnchorRef = useRef<HTMLSpanElement>(null);
  const holdSpaceTimerRef = useRef<number | null>(null);
  const holdSpaceStartedRef = useRef(false);
  const holdSpaceWindowKeyUpRef = useRef<
    ((event: KeyboardEvent) => void) | null
  >(null);
  const voiceDictationRef = useRef(voice?.dictation);
  const holdSpaceToTalkRef = useRef(holdSpaceToTalk);
  voiceDictationRef.current = voice?.dictation;
  holdSpaceToTalkRef.current = holdSpaceToTalk;
  const voiceEditorBinding = useMemo(
    () => ({
      getValue: () => richTextAreaRef.current?.getValue() ?? [],
      setValue: (value: Parameters<RichTextAreaInstance["setValue"]>[0]) =>
        richTextAreaRef.current?.setValue(value),
    }),
    [],
  );
  const voiceEditorRef = voice?.editorRef;

  useEffect(() => {
    if (!voiceEditorRef) {
      return;
    }
    voiceEditorRef.current = voiceEditorBinding;
    return () => {
      if (voiceEditorRef.current === voiceEditorBinding) {
        voiceEditorRef.current = null;
      }
    };
  }, [voiceEditorRef, voiceEditorBinding]);

  const removeHoldSpaceWindowListener = useCallback(() => {
    if (holdSpaceWindowKeyUpRef.current) {
      window.removeEventListener("keyup", holdSpaceWindowKeyUpRef.current);
      holdSpaceWindowKeyUpRef.current = null;
    }
  }, []);

  const finishHoldSpaceToTalk = useCallback(
    (insertSpaceOnShortPress: boolean) => {
      const pendingTimer = holdSpaceTimerRef.current;
      const started = holdSpaceStartedRef.current;

      if (pendingTimer !== null) {
        clearTimeout(pendingTimer);
        holdSpaceTimerRef.current = null;
      }
      holdSpaceStartedRef.current = false;
      removeHoldSpaceWindowListener();

      if (started) {
        void voiceDictationRef.current?.actions.stop();
        return;
      }

      if (pendingTimer !== null && insertSpaceOnShortPress) {
        richTextAreaRef.current?.getEditor()?.commands.insertContent(" ");
      }
    },
    [removeHoldSpaceWindowListener],
  );

  function isEditorKeyboardEvent(event: ReactKeyboardEvent<HTMLElement>) {
    const editorElement = richTextAreaRef.current?.getEditor()?.view.dom;
    return (
      editorElement != null &&
      event.target instanceof Node &&
      editorElement.contains(event.target)
    );
  }

  function handleHoldSpaceKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
    formProps?.onKeyDownCapture?.(event);
    if (
      event.defaultPrevented ||
      !holdSpaceToTalk ||
      richTextAreaProps?.disabled ||
      !isSpaceKey(event) ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.nativeEvent.isComposing ||
      !isEditorKeyboardEvent(event)
    ) {
      return;
    }

    const dictation = voiceDictationRef.current;
    const isHolding =
      holdSpaceTimerRef.current !== null || holdSpaceStartedRef.current;
    if (
      !dictation ||
      dictation.disabled ||
      (!isHolding &&
        (dictation.state.status === "starting" ||
          dictation.state.status === "recording"))
    ) {
      return;
    }

    event.preventDefault();
    if (event.repeat || isHolding) {
      return;
    }

    const windowKeyUp = (nativeEvent: KeyboardEvent) => {
      if (!isSpaceKey(nativeEvent)) {
        return;
      }
      nativeEvent.preventDefault();
      finishHoldSpaceToTalk(true);
    };
    holdSpaceWindowKeyUpRef.current = windowKeyUp;
    window.addEventListener("keyup", windowKeyUp);

    holdSpaceTimerRef.current = window.setTimeout(() => {
      holdSpaceTimerRef.current = null;
      const currentDictation = voiceDictationRef.current;
      if (
        !holdSpaceToTalkRef.current ||
        !currentDictation ||
        currentDictation.disabled
      ) {
        removeHoldSpaceWindowListener();
        return;
      }
      holdSpaceStartedRef.current = true;
      void currentDictation.actions.start();
    }, HOLD_SPACE_TO_TALK_DELAY_MS);
  }

  function handleHoldSpaceKeyUp(event: ReactKeyboardEvent<HTMLElement>) {
    formProps?.onKeyUpCapture?.(event);
    if (
      event.defaultPrevented ||
      !isSpaceKey(event) ||
      (holdSpaceTimerRef.current === null && !holdSpaceStartedRef.current)
    ) {
      return;
    }
    event.preventDefault();
    finishHoldSpaceToTalk(true);
  }

  useEffect(() => {
    const handleWindowBlur = () => {
      finishHoldSpaceToTalk(false);
    };
    window.addEventListener("blur", handleWindowBlur);

    return () => {
      window.removeEventListener("blur", handleWindowBlur);
      finishHoldSpaceToTalk(false);
    };
  }, [finishHoldSpaceToTalk]);

  async function handleSend(e: Event) {
    try {
      if (sendDisabled) {
        return;
      }
      const data = await form.validate();
      const content = richTextAreaRef.current?.getValue() || [];
      await onSend?.(e, { content, params: data });
    } catch (e) {
      console.error(e, "failed to send");
    }
  }

  useImperativeHandle(ref, () => {
    return {
      getValue: () => richTextAreaRef.current?.getValue() ?? [],
      setValue: (value) => richTextAreaRef.current?.setValue(value),
      getEditor: () => richTextAreaRef.current?.getEditor() ?? null,
      clearStack: () => richTextAreaRef.current?.clearStack(),
      submit: () => {
        void handleSend(new Event("submit"));
      },
    };
  });

  const _richTextAreaProps = {
    defaultValue: defaultContent,
    onChange: onContentChange,
    handleSend,
    ...richTextAreaProps,
  };

  // 命令面板默认锚定到 Sender 容器，使浮层贴着 Sender 弹出（Codex 风格）。
  // 业务可通过 commandPanelConfig.getAnchorElement 自定义覆盖。
  const commandPanelConfig = richTextAreaProps?.commandPanelConfig;
  if (commandPanelConfig && !commandPanelConfig.getAnchorElement) {
    _richTextAreaProps.commandPanelConfig = {
      ...commandPanelConfig,
      getAnchorElement: (editor) =>
        (editor.view.dom.closest(
          `.${agenticConfig.getPrefixCls("sender")}`,
        ) as HTMLElement) ?? null,
    };
  }

  const richTextAreaComponent = (
    <RichTextArea ref={richTextAreaRef} {..._richTextAreaProps} />
  );

  const sendBtnProps = {
    onSend: handleSend,
    onStop,
    sending,
    disabled: sendDisabled,
    tip: sendTip,
  };

  const baseSendBtnComponent = renderSubmit ? (
    renderSubmit(sendBtnProps)
  ) : (
    <SendBtn {...sendBtnProps} />
  );
  const sendBtnComponent = voice ? (
    <SenderVoiceActions
      controller={voice}
      controlsAnchorRef={voiceControlsAnchorRef}
      sendButton={baseSendBtnComponent}
      sendDisabled={Boolean(sendDisabled)}
    />
  ) : (
    baseSendBtnComponent
  );

  function header() {
    return renderHeader ? renderHeader() : null;
  }

  function body() {
    return renderBody ? (
      renderBody({ components: { richTextAreaComponent, sendBtnComponent } })
    ) : (
      <div>{richTextAreaComponent}</div>
    );
  }

  function footer() {
    return renderFooter ? (
      renderFooter({ components: { richTextAreaComponent, sendBtnComponent } })
    ) : (
      <div className={`${prefixCls}-footer`}>{sendBtnComponent}</div>
    );
  }

  function renderContent() {
    return (
      <>
        {header?.()}
        {body?.()}
        {footer?.()}
        {voice ? (
          <SenderVoicePortal
            controller={voice}
            controlsAnchorRef={voiceControlsAnchorRef}
            portalContainer={voicePortalContainer}
          />
        ) : null}
      </>
    );
  }

  // glow 支持 boolean（开关）| GlowBorderProps（开启并定制）。
  // 归一化：enabled 决定是否渲染；glowProps 为透传给 GlowBorder 的配置。
  // 未显式指定 loops 时默认无限循环，保持 Sender 常亮流光的既有行为。
  const glowEnabled = Boolean(glow);
  const glowProps = typeof glow === "object" ? glow : undefined;

  return (
    <Form
      {...formProps}
      form={form}
      onKeyDownCapture={handleHoldSpaceKeyDown}
      onKeyUpCapture={handleHoldSpaceKeyUp}
      className={cn(prefixCls, glowEnabled && `${prefixCls}-glow`, className)}
    >
      {glowEnabled && <GlowBorder {...glowProps} />}
      {renderContent()}
    </Form>
  );
};

const forwardRefSender = Object.assign(forwardRef(Sender), {
  SelectButton,
  ToggleButton,
  RichTextArea,
  ModeSelect,
  ParamsConfig,
  Helper,
  QuoteReference,
  StackUpload,
  SendMessageQueue,
  VoiceInput: SenderVoiceInputSlot,
  useVoice: useSenderVoice,
  Mobile: SenderMobile,
});

export default forwardRefSender;

export { forwardRefSender as Sender };
