import type { ReactNode } from 'react';
import type { VikingBotInteractionProps } from '../interaction/types.js';

export interface VikingBotConfirmationRow {
  label: ReactNode;
  value: ReactNode;
}

export interface VikingBotConfirmationLabels {
  title: string;
  edit: string;
  confirm: string;
  submitFailed: string;
}

/** A host-provided summary; the host owns validation, editing and submission. */
export interface VikingBotConfirmationProps extends Pick<
  VikingBotInteractionProps,
  | 'locale'
  | 'requestKey'
  | 'className'
  | 'disabled'
  | 'submitting'
  | 'error'
  | 'slots'
  | 'onCancel'
> {
  /** 展示的字段名称和值。Summary rows. */
  rows: readonly VikingBotConfirmationRow[];
  /** 摘要标题。Summary heading. */
  title?: ReactNode;
  /** 按需覆盖内置文案。Override individual labels. */
  labels?: Partial<VikingBotConfirmationLabels>;
  /** 返回宿主编辑界面。Return to editing. */
  onEdit?: () => void;
  /** 提交确认。省略时按钮禁用，拒绝的 Promise 可重试。Return a promise for async confirmation. */
  onConfirm?: () => void | Promise<void>;
}
