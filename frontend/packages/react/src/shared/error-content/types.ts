import type { CSSProperties, ReactNode } from 'react';
import type { EmptyIllustration } from '../empty-state/illustrated-empty.js';

export type ErrorContentSize = 'default' | 'compact' | 'inline' | 'inline-card';

export type ErrorContentIllustration =
  EmptyIllustration | Exclude<ReactNode, string> | null;

export interface ErrorContentLabels {
  details?: string;
  hideDetails?: string;
  detailsTitle?: string;
  copyDetails?: string;
  copied?: string;
  copyFailed?: string;
}

export interface ErrorContentProps {
  /** 主标题，由调用方显式提供。 */
  title: ReactNode;
  /** 副说明，由调用方显式提供；不传则不渲染。 */
  description?: ReactNode;
  /** 可折叠技术详情原文；传入时渲染「查看详情」与复制按钮，不传则不渲染。 */
  details?: string;
  /** 容器尺寸：`default` 页面大区块、`compact` 局部弹窗/模块、`inline` 纯文本轻行内、`inline-card` 灰底紧凑卡片条。 */
  size?: ErrorContentSize;
  /**
   * 插画或图标：
   * - `default` / `compact`：支持内置插画名（默认 `'load-failed'`）、任意自定义 `ReactNode`，传 `null` 隐藏。
   * - `inline`：默认不渲染图标；可传入自定义 `ReactNode` 显示前置图标；传入内置名字符串会在开发模式发出警告并忽略。
   * - `inline-card`：默认渲染 12px 警示圆圈图标；可传入自定义 `ReactNode` 替换，传 `null` 隐藏；传入内置名字符串会在开发模式发出警告并回退默认图标。
   */
  illustration?: ErrorContentIllustration;
  /** 操作区，由调用方自由传入任意按钮或控件组合。 */
  actions?: ReactNode;
  /** 内置控件文案覆盖（查看详情 / 收起详情 / 复制详情 / 已复制）。 */
  labels?: ErrorContentLabels;
  /** 无障碍语义角色；默认 `'alert'`，中性态（如 404 / 无法预览）可显式传 `'status'`。 */
  role?: 'alert' | 'status';
  /** 附加样式类。Additional CSS class. */
  className?: string;
  /** 内联样式。Inline styles. */
  style?: CSSProperties;
}
