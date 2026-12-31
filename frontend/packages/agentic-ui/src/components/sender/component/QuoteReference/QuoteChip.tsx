/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../config-provider";
import classNames from "clsx";
import { MessageSquareText, X } from "lucide-react";
import type { ReactNode } from "react";

import { useT } from "../../../../i18n";

export type QuoteChipProps = {
  count: number;
  summary?: ReactNode;
  icon?: ReactNode;
  clearable?: boolean;
  active?: boolean;
  onClear?: (e: React.MouseEvent) => void;
};

/** 纯展示：Sender 上方的引用触发器（Codex 风格）。 */
export const QuoteChip = (props: QuoteChipProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const t = useT("quoteReference");
  const { count, summary, icon, clearable, active, onClear } = props;

  return (
    <div
      className={classNames(`${prefixCls}-quote-reference--chip`, {
        [`${prefixCls}-quote-reference--chip-active`]: active,
      })}
    >
      <span className={`${prefixCls}-quote-reference--chip-icon`}>
        {icon ?? <MessageSquareText size={14} strokeWidth={1.8} />}
      </span>
      <span className={`${prefixCls}-quote-reference--chip-label`}>
        {summary ?? t("summaryDefault", { count })}
      </span>
      {clearable ? (
        <button
          type="button"
          className={`${prefixCls}-quote-reference--chip-close`}
          aria-label={t("clearAriaLabel")}
          onClick={onClear}
        >
          <X size={12} strokeWidth={2} />
        </button>
      ) : null}
    </div>
  );
};

export default QuoteChip;
