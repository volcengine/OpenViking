/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
export type MaybePromise<T> = T | Promise<T>;

export interface EllipsisTextProps {
  className?: string;
  text?: string;
  showTooltip?: boolean;
  linkHref?: string;
  linkTarget?: string;
  onLinkClick?: () => MaybePromise<unknown>;
  onEllipsisChange?: (isEllipsis: boolean) => void;
  tooltipContentClassName?: string;
}
