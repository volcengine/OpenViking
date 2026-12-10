/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../config-provider";
import classNames from "clsx";
import { Pencil, X } from "lucide-react";
import type { ReactNode } from "react";

import type { QuoteReferenceItem } from "./interface";

import { useT } from "../../../../i18n";

export type QuotePanelProps = {
  items: QuoteReferenceItem[];
  maxLines?: number;
  renderItem?: (item: QuoteReferenceItem, index: number) => ReactNode;
  onEdit?: (item: QuoteReferenceItem, index: number) => void;
  onRemove?: (item: QuoteReferenceItem, index: number) => void;
};

/** 纯展示：注释列表，逐条展示「所选文本 + 用户评论」，支持 hover 编辑 / 删除。 */
export const QuotePanel = (props: QuotePanelProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const t = useT("quoteReference");
  const { items, maxLines = 3, renderItem, onEdit, onRemove } = props;

  const clampStyle =
    maxLines > 0
      ? ({ WebkitLineClamp: maxLines } as React.CSSProperties)
      : undefined;

  return (
    <div className={`${prefixCls}-quote-reference--panel`}>
      {items.map((item, index) => {
        const key = item.id ?? index;
        if (renderItem) {
          return <div key={key}>{renderItem(item, index)}</div>;
        }
        return (
          <div key={key} className={`${prefixCls}-quote-reference--panel-item`}>
            <div className={`${prefixCls}-quote-reference--panel-item-index`}>
              {index + 1}.
            </div>

            <div className={`${prefixCls}-quote-reference--panel-item-content`}>
              <div className={`${prefixCls}-quote-reference--panel-item-field`}>
                <div
                  className={`${prefixCls}-quote-reference--panel-item-field-header`}
                >
                  <div
                    className={`${prefixCls}-quote-reference--panel-item-label`}
                  >
                    {t("textLabel")}
                  </div>
                  <div
                    className={`${prefixCls}-quote-reference--panel-item-actions`}
                  >
                    {onEdit ? (
                      <button
                        type="button"
                        className={`${prefixCls}-quote-reference--panel-item-action`}
                        aria-label={t("editAriaLabel")}
                        onClick={() => onEdit(item, index)}
                      >
                        <Pencil size={14} strokeWidth={2} />
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className={`${prefixCls}-quote-reference--panel-item-action`}
                      aria-label={t("deleteAriaLabel")}
                      onClick={() => onRemove?.(item, index)}
                    >
                      <X size={14} strokeWidth={2} />
                    </button>
                  </div>
                </div>
                <div
                  className={classNames(
                    `${prefixCls}-quote-reference--panel-item-text`,
                    {
                      [`${prefixCls}-quote-reference--panel-item-clamp`]:
                        maxLines > 0,
                    },
                  )}
                  style={clampStyle}
                  title={item.text}
                >
                  {item.text}
                </div>
              </div>

              {item.comment ? (
                <div
                  className={`${prefixCls}-quote-reference--panel-item-field`}
                >
                  <div
                    className={`${prefixCls}-quote-reference--panel-item-label`}
                  >
                    {t("commentLabel")}
                  </div>
                  <div
                    className={classNames(
                      `${prefixCls}-quote-reference--panel-item-text`,
                      {
                        [`${prefixCls}-quote-reference--panel-item-clamp`]:
                          maxLines > 0,
                      },
                    )}
                    style={clampStyle}
                    title={item.comment}
                  >
                    {item.comment}
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        );
      })}
    </div>
  );
};

export default QuotePanel;
