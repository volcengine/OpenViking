/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useT } from "../../../../i18n";
import { useConfig } from "../../../config-provider";
import { Popover } from "@arco-design/web-react";
import type { SendBtnProps } from "./interface";
import { IconRecordStop, IconArrowUp } from "@arco-design/web-react/icon/index.js";

import cn from "clsx";

const SendBtn = function (props: SendBtnProps) {
  const t = useT("senderMobile");
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("sender");

  const {
    onSend,
    onStop,
    sending,
    tip,
    className,
    disabled,
    shape = "square",
    ...restProps
  } = props;

  function onClick(e: React.MouseEvent<HTMLButtonElement>) {
    if (sending) {
      onStop?.(e.nativeEvent);
    } else {
      onSend?.(e.nativeEvent);
    }
  }

  return (
    <Popover content={tip}>
      <div>
        <button
          type="button"
          aria-label={sending ? t("stopTitle") : t("sendTitle")}
          className={cn(
            `${prefixCls}-sendBtn`,
            `${prefixCls}-send-btn--submit-button`,
            {
              [`${prefixCls}-send-btn--circle`]: shape === "circle",
              [`${prefixCls}-send-btn--disabled`]: disabled,
            },
            className,
          )}
          onClick={onClick}
          disabled={disabled}
          {...restProps}
        >
          {sending ? <IconRecordStop /> : <IconArrowUp />}
        </button>
      </div>
    </Popover>
  );
};

export default SendBtn;
