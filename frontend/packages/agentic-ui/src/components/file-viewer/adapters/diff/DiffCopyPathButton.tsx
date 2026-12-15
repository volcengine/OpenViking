/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { Tooltip } from "@arco-design/web-react";
import { Check, Copy, CircleAlert } from "lucide-react";
import useCopy from "../../../../hooks/use-copy";
import type { DiffTranslate } from "./messages";

export const DiffCopyPathButton = ({
  path,
  prefix,
  t,
}: {
  path: string;
  prefix: string;
  t: DiffTranslate;
}) => {
  const { copied, failed, copy } = useCopy(1500);
  const label = t(
    copied ? "pathCopied" : failed ? "copyPathFailed" : "copyPath",
  );
  const Icon = copied ? Check : failed ? CircleAlert : Copy;
  return (
    <>
      <Tooltip content={label} trigger={["hover", "focus"]} escToClose>
        <button
          type="button"
          className={`${prefix}__copy-path`}
          aria-label={label}
          data-copy-status={copied ? "success" : failed ? "error" : "idle"}
          onClick={() => void copy(path)}
        >
          <Icon aria-hidden="true" />
        </button>
      </Tooltip>
      <span className={`${prefix}__copy-feedback`} role="status">
        {copied || failed ? label : ""}
      </span>
    </>
  );
};
