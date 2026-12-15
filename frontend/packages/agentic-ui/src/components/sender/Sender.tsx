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
  useImperativeHandle,
  useRef,
} from "react";
import type { RichTextAreaInstance } from "./component/RichTextArea/interface";
import { GlowBorder } from "./component/GlowBorder";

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
  } = props;

  const [form] = useForm(formProps?.form);
  const richTextAreaRef = useRef<RichTextAreaInstance>(null);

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

  const sendBtnComponent = renderSubmit ? (
    renderSubmit(sendBtnProps)
  ) : (
    <SendBtn {...sendBtnProps} />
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
      className={cn(prefixCls, glowEnabled && `${prefixCls}-glow`, className)}
    >
      {glowEnabled && <GlowBorder {...glowProps} />}
      {renderContent()}
    </Form>
  );
};

const forwardRefSender = forwardRef(Sender);

export default forwardRefSender;

export { forwardRefSender as Sender };
