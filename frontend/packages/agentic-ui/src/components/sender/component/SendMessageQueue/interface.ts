/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type {
  ButtonHTMLAttributes,
  CSSProperties,
  HTMLAttributes,
  ReactNode,
  RefCallback,
} from "react";
import type { UploadItem } from "../../../upload";

/** 队列消息及附件；业务可扩展此类型保存原始富文本等数据。 */
export interface SendMessageQueueItem {
  /** 队列内唯一且稳定的标识。 */
  id: string;
  text?: string;
  attachments?: readonly UploadItem[];
  disabled?: boolean;
  extra?: Record<string, unknown>;
}

export interface SendMessageQueueItemRenderContext<
  T extends SendMessageQueueItem = SendMessageQueueItem,
> {
  item: T;
  index: number;
  disabled: boolean;
  isEditing: boolean;
  isDragging: boolean;
  draggable: boolean;
  /** 自定义行的根元素必须绑定此对象，以保留定位与排序能力。 */
  itemProps: HTMLAttributes<HTMLDivElement> & {
    ref: RefCallback<HTMLDivElement>;
  };
  /** 自定义拖拽按钮必须绑定此对象，以保留鼠标、触屏与键盘操作。 */
  dragHandleProps: ButtonHTMLAttributes<HTMLButtonElement> & {
    ref: RefCallback<HTMLButtonElement>;
  };
  onImmediatelySend?: () => void;
  onEdit?: () => void;
  onDelete?: () => void;
}

export interface SendMessageQueueRenderContext<
  T extends SendMessageQueueItem = SendMessageQueueItem,
> {
  items: readonly T[];
  /** 已绑定拖拽能力的队列行；可与 renderItem 配合完全替换 UI。 */
  itemsNode: ReactNode;
  disabled: boolean;
  editingId?: string;
  immediatelySend: (id: string) => void;
  edit: (id: string) => void;
  delete: (id: string) => void;
  /** 请求将指定消息移动到目标索引，不受 draggable 限制，不直接修改传入的数据。 */
  move: (id: string, toIndex: number) => void;
}

export interface SendMessageQueueProps<
  T extends SendMessageQueueItem = SendMessageQueueItem,
> {
  /** 受控队列，组件不会自行新增、更新、发送或删除消息。 */
  items: readonly T[];
  onImmediatelySend?: (item: T, index: number) => void;
  onEdit?: (item: T, index: number) => void;
  onDelete?: (item: T, index: number) => void;
  /** 排序请求；业务接收新顺序后更新 items。 */
  onReorder?: (items: T[]) => void;
  /** 仅标记编辑态，编辑流程由业务实现。 */
  editingId?: string;
  disabled?: boolean;
  /** 默认开启；仅控制拖拽排序，需提供 onReorder，不影响 ctx.move。 */
  draggable?: boolean;
  render?: (ctx: SendMessageQueueRenderContext<T>) => ReactNode;
  renderItem?: (ctx: SendMessageQueueItemRenderContext<T>) => ReactNode;
  className?: string;
  style?: CSSProperties;
}
