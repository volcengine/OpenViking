/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";
import { useConfig } from "../config-provider";

import clsx from "clsx";
import type { ReactNode } from "react";

import { ReactComponent as IconCopyActive } from "../../assets/error-card/chat-copy-active.svg";
import { ReactComponent as IconCopy } from "../../assets/error-card/copy.svg";
import { ReactComponent as IconWarning } from "../../assets/error-card/warning.svg";
import useCopy from "../../hooks/use-copy";

export type ErrorCardProps = {
  requestId?: string | number;
  content?: string;
  className?: string;
};

const IconWrapper = (icon: ReactNode) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("error-card");

  return <div className={`${prefixCls}-error-card-1`}>{icon}</div>;
};

const ErrorCard = (props: ErrorCardProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("error-card");

  const { requestId, content, className } = props;
  const { copied, copy } = useCopy(3000);

  return (
    <div className={clsx(`${prefixCls}-error-card-2`, className)}>
      <div className={`${prefixCls}-error-card-3`}>
        {IconWrapper(<IconWarning />)}

        <div className={`${prefixCls}-error-card-4`}>{content}</div>
      </div>
      {requestId && (
        <div className={`${prefixCls}-error-card-5`}>
          {copied
            ? IconWrapper(<IconCopyActive />)
            : IconWrapper(
                <IconCopy
                  onClick={async () => {
                    await copy(String(requestId));
                  }}
                />,
              )}
          <div className={`${prefixCls}-error-card-6`}>{requestId}</div>
        </div>
      )}
    </div>
  );
};

export default ErrorCard;
