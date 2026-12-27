/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { RichTextAreaProps } from "./component/RichTextArea/interface";
import type { SendBtnProps } from "./component/SendBtn/interface";
import type { SenderProps } from "./interface";
import type { SenderVoiceInputError } from "./component/VoiceInput/interface";

export type SenderMobileInputMode = "text" | "voice";

export type SenderMobileProps = {
  className?: string;
  defaultInputMode?: SenderMobileInputMode;
  defaultFocused?: boolean;
  apiKey?: string;
  serviceUrl?: string;
  resourceId?: string;
  language?: string;
  onError?: (error: SenderVoiceInputError) => void;
  voiceDisabled?: boolean;
  showCamera?: boolean;
  onCameraClick?: () => void;
  sendDisabled?: SenderProps["sendDisabled"];
  sending?: SenderProps["sending"];
  onSend?: SenderProps["onSend"];
  onStop?: SenderProps["onStop"];
  sendTip?: SendBtnProps["tip"];
  defaultContent?: RichTextAreaProps["defaultValue"];
  onContentChange?: RichTextAreaProps["onChange"];
  placeholder?: RichTextAreaProps["placeholder"];
  extensions?: RichTextAreaProps["extensions"];
  richTextAreaStyle?: RichTextAreaProps["style"];
  richTextAreaClassName?: RichTextAreaProps["className"];
  minRows?: RichTextAreaProps["minRows"];
  maxRows?: RichTextAreaProps["maxRows"];
  lineHeight?: RichTextAreaProps["lineHeight"];
  maxLength?: RichTextAreaProps["maxLength"];
  onMaxLengthExceed?: RichTextAreaProps["onMaxLengthExceed"];
  getTextCount?: RichTextAreaProps["getTextCount"];
  mentionConfig?: RichTextAreaProps["mentionConfig"];
  slashCommandConfig?: RichTextAreaProps["slashCommandConfig"];
  transformerJson2Value?: RichTextAreaProps["transformerJson2Value"];
  onRemoveModeTag?: RichTextAreaProps["onRemoveModeTag"];
  onPaste?: RichTextAreaProps["onPaste"];
  onPasteFile?: RichTextAreaProps["onPasteFile"];
};
