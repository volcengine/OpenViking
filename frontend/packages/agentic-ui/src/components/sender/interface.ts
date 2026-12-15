/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import type { FormProps } from "@arco-design/web-react";
import type { ReactNode } from "react";
import type {
  RichTextAreaInstance,
  RichTextAreaProps,
} from "./component/RichTextArea/interface";
import {
  type RichTextValue,
  ERichTextType,
} from "../rich-text-block/rich-text";
import type { SendBtnProps } from "./component/SendBtn/interface";
import type { SenderVoiceController } from "./component/Voice/interface";
import type { GlowBorderProps } from "./component/GlowBorder";

export { ERichTextType };

type renderComponent = ({
  components,
}: {
  components: {
    richTextAreaComponent: ReactNode;
    sendBtnComponent: ReactNode;
  };
}) => ReactNode;

export type SenderProps = {
  formProps?: FormProps;
  className?: string;
  renderHeader?: () => ReactNode;
  renderBody?: renderComponent;
  renderFooter?: renderComponent;
  defaultContent?: RichTextAreaProps["defaultValue"];
  onContentChange?: RichTextAreaProps["onChange"];
  onSend?: (
    e: Event,
    data: {
      content: RichTextValue[];
      params: Record<string, any>;
    },
  ) => Promise<void> | void;
  sendDisabled?: boolean;
  onStop?: (e: Event) => Promise<void> | void;
  sendTip?: SendBtnProps["tip"];
  renderSubmit?: (props: SendBtnProps) => ReactNode;
  sending?: boolean;

  /**
   * Unified dictation + realtime voice controller created by `useSenderVoice`.
   * Sender injects the voice actions next to its existing send button.
   */
  voice?: SenderVoiceController;

  /**
   * Whether holding Space in the focused editor starts dictation and releasing
   * it stops dictation. A short Space press still inserts a normal space.
   * Requires `voice.dictation` to be configured.
   * @default false
   */
  holdSpaceToTalk?: boolean;

  /**
   * Optional boundary for realtime voice overlays.
   * When omitted, overlays are rendered against the viewport. When provided,
   * the target element becomes the positioning boundary for embedded previews
   * and should establish a containing block, for example with `position: relative`.
   * Pass `null` while the target ref is not ready.
   */
  voicePortalContainer?: HTMLElement | null;

  /**
   * 边框流光效果：
   * - `false`（默认）：关闭；
   * - `true`：以默认配置开启；
   * - 传入 `GlowBorderProps` 对象：开启并精细定制（颜色、时长、圈数等）。
   * @default false
   */
  glow?: boolean | GlowBorderProps;

  /**
   * RichTextArea 富文本输入框组件的 props
   */
  richTextAreaProps?: RichTextAreaProps;
};

export type SenderInstance = RichTextAreaInstance & {
  submit: () => void;
};
