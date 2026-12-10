/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import clsx from "clsx";
import { CornerDownRight, GripVertical, Pencil, Trash2 } from "lucide-react";

import { useT } from "../../../../i18n";
import { useConfig } from "../../../config-provider";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../../tooltip";
import { QueueAttachments } from "./QueueAttachments";
import type {
  SendMessageQueueItem,
  SendMessageQueueItemRenderContext,
} from "./interface";

export function QueueItem<T extends SendMessageQueueItem>({
  context,
  overlay = false,
}: {
  context: SendMessageQueueItemRenderContext<T>;
  overlay?: boolean;
}) {
  const { getPrefixCls } = useConfig();
  const prefixCls = getPrefixCls("send-message-queue");
  const t = useT("sendMessageQueue");
  const {
    item,
    index,
    disabled,
    isEditing,
    isDragging,
    draggable,
    itemProps,
    dragHandleProps,
    onImmediatelySend,
    onEdit,
    onDelete,
  } = context;
  const attachments = item.attachments ?? [];
  const text = item.text?.trim() || (attachments.length ? "" : t("message"));
  const actions = [
    {
      key: "immediatelySend",
      icon: CornerDownRight,
      onClick: onImmediatelySend,
    },
    { key: "edit", icon: Pencil, onClick: onEdit },
    { key: "delete", icon: Trash2, onClick: onDelete },
  ];

  return (
    <div
      {...(overlay ? { "aria-hidden": true } : itemProps)}
      className={clsx(`${prefixCls}-item`, {
        [`${prefixCls}-item-dragging`]: overlay,
        [`${prefixCls}-item-placeholder`]: isDragging && !overlay,
        [`${prefixCls}-item-editing`]: isEditing,
        [`${prefixCls}-item-disabled`]: disabled,
      })}
    >
      {draggable &&
        (overlay ? (
          <span className={`${prefixCls}-drag`}>
            <GripVertical aria-hidden />
          </span>
        ) : (
          <button {...dragHandleProps} className={`${prefixCls}-drag`}>
            <GripVertical aria-hidden />
          </button>
        ))}
      {attachments.length > 0 && (
        <QueueAttachments
          attachments={attachments}
          prefixCls={prefixCls}
          interactive={!overlay}
        />
      )}
      <span className={`${prefixCls}-text`} title={item.text}>
        {text}
      </span>
      {isEditing ? (
        <span className={`${prefixCls}-editing`} role="status">
          {t("editing")}
        </span>
      ) : (
        <div className={`${prefixCls}-actions`}>
          {actions.map(({ key, icon: Icon, onClick }) => {
            if (!onClick) return null;
            return overlay ? (
              <span key={key} className={`${prefixCls}-action`}>
                <Icon aria-hidden />
              </span>
            ) : (
              <Tooltip key={key}>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    onClick={onClick}
                    disabled={disabled}
                    className={`${prefixCls}-action`}
                    aria-label={`${t(key)} ${index + 1}`}
                  >
                    <Icon aria-hidden />
                  </button>
                </TooltipTrigger>
                <TooltipContent>{t(key)}</TooltipContent>
              </Tooltip>
            );
          })}
        </div>
      )}
    </div>
  );
}
