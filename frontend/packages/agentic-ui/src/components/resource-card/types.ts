/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { CSSProperties, ReactNode, UIEvent } from "react";

export enum ResourceType {
  File = "file",
  Link = "link",
  PDF = "pdf",
}

export interface ResourceCardProps {
  className?: string;
  style?: CSSProperties;
  url?: string;
  icon?: ReactNode;
  title?: string | ReactNode;
  type?: ResourceType;
  closable?: boolean;
  onClose?: () => void;
  previewEnabled?: boolean;
  previewTip?: ReactNode;
  onPreview?: (e: UIEvent) => void;
}
