/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

export { default, Sender } from "./Sender";
export {
  type SenderInstance,
  type SenderProps,
  ERichTextType,
} from "./interface";
export {
  SenderVoiceInputSlot,
  useVolcSpeechToText,
} from "./component/VoiceInput";
export type {
  SenderVoiceDisplayMode,
  SenderVoiceInputError,
  SenderVoiceInputErrorCode,
  SenderVoiceInputSlotProps,
} from "./component/VoiceInput/interface";
export { useSenderVoice } from "./component/Voice";
export type {
  SenderRealtimeVoiceController,
  VoiceTranscriptUpdate,
  SenderVoiceChatEntry,
  SenderRealtimeVoiceOptions,
  SenderVoiceChatMessage,
  SenderVoiceChatSession,
  SenderVoiceController,
  SenderVoiceDictationController,
  SenderVoiceDictationOptions,
  SenderVoiceEditorInstance,
  SenderVoicePresentation,
  UseSenderVoiceOptions,
} from "./component/Voice";
export {
  SenderMobile,
  type SenderMobileInputMode,
  type SenderMobileProps,
} from "./SenderMobile";
export type { RichTextValue } from "../rich-text-block/rich-text";
export {
  default as QuoteReference,
  type AnnotatableTextInstance,
  type AnnotatableTextProps,
  type AnnotationSelection,
  type CreateRenderContext,
  type EditRenderContext,
  type QuoteReferenceItem,
  type QuoteReferenceProps,
  type ToolbarRenderContext,
} from "./component/QuoteReference";
export {
  default as CommandPanelList,
  type CommandPanelListProps,
  type CommandPanelListRef,
} from "./component/RichTextArea/extension/CommandPanelSlot/CommandPanelList";
export {
  default as StackUpload,
  type StackUploadProps,
} from "./component/StackUpload";
export {
  SendMessageQueue,
  type SendMessageQueueItem,
  type SendMessageQueueItemRenderContext,
  type SendMessageQueueProps,
  type SendMessageQueueRenderContext,
} from "./component/SendMessageQueue";
export type {
  commandPanelConfig as CommandPanelConfig,
  commandPanelItem as CommandPanelItem,
  commandPanelGroup as CommandPanelGroup,
  commandPanelOption as CommandPanelOption,
  LinkParser,
  linkTagConfig as LinkTagConfig,
  LongTextPasteConfig,
  LongTextPasteContext,
} from "./component/RichTextArea/interface";
