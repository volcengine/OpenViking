import type { CSSProperties, ReactNode } from 'react';
import type { Locale } from '../../locale.js';

export type NoticeType =
  'info' | 'success' | 'warning' | 'error' | 'normal' | 'loading';

export interface NoticeConfig {
  /** 通知正文，操作请放入 btn。Body content, separate from actions. */
  content: ReactNode;
  /** 同一列表内稳定的标识。Stable notice identifier. */
  id?: string;
  /** 可选标题。Optional heading. */
  title?: ReactNode;
  /** 自定义图标。Custom icon. */
  icon?: ReactNode;
  /** 控制图标是否可见。Show the status icon. */
  showIcon?: boolean;
  /** 自动关闭毫秒数。0 表示常驻，同一 ID 更新展示时不会重计，改变 duration 会重计。Same-ID edits keep the timer unless duration changes. */
  duration?: number;
  /** 是否提供关闭按钮。Show a close control. */
  closable?: boolean;
  /** 替换关闭图标。Custom close icon. */
  closeIcon?: ReactNode;
  /** 附加样式类。Additional CSS class. */
  className?: string;
  /** 内联样式。Inline styles. */
  style?: CSSProperties;
  /** Called immediately when the close button or auto-dismiss timer removes the notice. */
  onDismiss?: () => void;
  /** Called once after actual removal, including programmatic removal and clearing. Folding is not removal. */
  onClose?: () => void;
  /** 操作区内容，与正文分开。Action area, separate from content. */
  btn?: ReactNode;
}

export interface NoticeItem extends NoticeConfig {
  /** 同一列表内唯一的稳定标识。Unique ID within this list. */
  id: string;
  /** 状态决定通知的视觉表现。Notice status. */
  type: NoticeType;
}

export interface NoticeLabels {
  region: string;
  close: string;
}

export interface NoticeOptions {
  locale?: Locale;
  labels?: Partial<NoticeLabels>;
}

export type NoticeApi = Record<NoticeType, (config: NoticeConfig) => string> & {
  remove: (id: string) => void;
  clear: () => void;
};
