/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  Clock3,
  Loader2,
  XCircle,
} from "lucide-react";
import { useConfig } from "../config-provider";
import type { ActivityStatus, ActivityStatusIconProps } from "./types";

const statusIcons = {
  queued: Clock3,
  running: Loader2,
  success: CheckCircle2,
  failed: XCircle,
  declined: Ban,
  pendingApproval: AlertTriangle,
};

export function isActivityStatus(status: string): status is ActivityStatus {
  return Object.prototype.hasOwnProperty.call(statusIcons, status);
}

export function ActivityStatusIcon({ status }: ActivityStatusIconProps) {
  const prefixCls = useConfig().getPrefixCls("activity");
  const Icon = statusIcons[status];

  return (
    <Icon
      aria-hidden
      className={status === "running" ? `${prefixCls}-spin` : undefined}
      size={14}
    />
  );
}
