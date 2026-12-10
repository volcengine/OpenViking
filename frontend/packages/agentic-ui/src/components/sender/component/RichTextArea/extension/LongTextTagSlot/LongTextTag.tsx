/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../../../config-provider";
import { useState, type MouseEvent, type ReactNode } from "react";
import { Button, Modal, Tooltip } from "@arco-design/web-react";
import cn from "clsx";

import { useT } from "../../../../../../i18n";
import { DownloadIcon } from "lucide-react";

export type LongTextTagProps = {
  /** 完整文本内容 */
  content: string;
  /** Tag 上展示的摘要 */
  label: string;
  /** hover 提示 */
  tooltip?: ReactNode;
  /** 弹窗标题，缺省取 label */
  modalTitle?: ReactNode;
  /**
   * 「查看全文」弹窗的预览长度，默认 5000。
   * 内容超过该长度时弹窗只渲染前 `previewLength` 个字符，避免一次性全量渲染卡顿；
   * 完整内容通过「下载原文」获取。<=0 表示不截断。
   */
  previewLength?: number;
  /** chip（Tag 本体）的自定义类名 */
  className?: string;
  /** 「查看全文」弹窗根节点的自定义类名，与内置类名合并 */
  modalClassName?: string;
};

const DEFAULT_PREVIEW_LENGTH = 5000;

/** 触发浏览器下载纯文本为 .txt */
function downloadText(text: string, filename: string) {
  const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/**
 * 超长文本折叠 Tag（纯 UI）：
 * - chip 形态，前置引用图标 + 摘要文案，超长省略
 * - hover 提示可查看全部
 * - 点击弹出 Modal 展示文本
 *
 * 性能：内容超过 `previewLength` 时，Modal 只渲染前 N 字符并在 footer 提供
 * 「下载原文」入口，避免一次性把百万字符塞进单个 <pre> 导致主线程卡死
 * （全量渲染即便由用户主动触发也会卡顿，故不提供「展开全文」）。
 * 与富文本 Node/粘贴逻辑解耦，可独立复用。
 */
const LongTextTag = (props: LongTextTagProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const {
    content,
    label,
    tooltip,
    modalTitle,
    previewLength = DEFAULT_PREVIEW_LENGTH,
    className,
    modalClassName,
  } = props;
  const t = useT("longTextTag");
  const [visible, setVisible] = useState(false);

  const truncated = previewLength > 0 && content.length > previewLength;
  const displayContent = truncated ? content.slice(0, previewLength) : content;
  const restCount = content.length - previewLength;

  function handleClick(e: MouseEvent) {
    e.preventDefault();
    e.stopPropagation();
    setVisible(true);
  }

  return (
    <>
      <Tooltip content={tooltip} position="top" disabled={!tooltip}>
        <span
          className={cn(
            `${prefixCls}-rich-text-area-extension-long-text-tag-slot--long-text-tag`,
            className,
          )}
          onClick={handleClick}
        >
          <span
            className={`${prefixCls}-rich-text-area-extension-long-text-tag-slot--long-text-tag-icon`}
          >
            &#8220;
          </span>
          <span
            className={`${prefixCls}-rich-text-area-extension-long-text-tag-slot--long-text-tag-label`}
          >
            {label}
          </span>
        </span>
      </Tooltip>
      <Modal
        title={modalTitle ?? label}
        visible={visible}
        footer={
          truncated ? (
            <div
              className={`${prefixCls}-rich-text-area-extension-long-text-tag-slot--long-text-tag-overflow`}
            >
              <span
                className={`${prefixCls}-rich-text-area-extension-long-text-tag-slot--long-text-tag-overflow-tip`}
              >
                {t("overflowTip", { previewLength, restCount })}
              </span>
              <div
                className={`${prefixCls}-rich-text-area-extension-long-text-tag-slot--long-text-tag-overflow-actions`}
              >
                <Button
                  className={`${prefixCls}-rich-text-area-extension-long-text-tag-slot--long-text-tag-download-btn`}
                  size="small"
                  onClick={() => downloadText(content, "long-text.txt")}
                  iconOnly
                  icon={<DownloadIcon size={16} />}
                ></Button>
              </div>
            </div>
          ) : null
        }
        onCancel={() => setVisible(false)}
        className={cn(
          `${prefixCls}-rich-text-area-extension-long-text-tag-slot--long-text-tag-modal`,
          modalClassName,
        )}
        autoFocus={false}
        focusLock
        unmountOnExit
      >
        <pre
          className={`${prefixCls}-rich-text-area-extension-long-text-tag-slot--long-text-tag-content`}
        >
          {displayContent}
          {truncated ? "…" : null}
        </pre>
      </Modal>
    </>
  );
};

export default LongTextTag;
