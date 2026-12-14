/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { CSSProperties, ReactNode } from "react";

export enum MediaType {
  Image = "image",
  Video = "video",
}

type MediaString = "image" | "video";

export interface MediaOptions {
  type: MediaString;
  src: string;
  alt?: string;
}

export interface MediaProps extends MediaOptions {
  wrapperClassName?: string;
  wrapperStyle?: CSSProperties;
  className?: string;
  style?: CSSProperties;
  mask?: ReactNode;
  previewEnabled?: boolean;
  previewTip?: ReactNode;
  showPlayButton?: boolean;
  onClick?: () => void;
}

export interface MediaGroupProps {
  className?: string;
  style?: CSSProperties;
  mediaWrapperClassName?: string;
  mediaWrapperStyle?: CSSProperties;
  mediaClassName?: string;
  mediaStyle?: CSSProperties;
  items: MediaOptions[];
  maxVisible?: number;
  previewEnabled?: boolean;
  previewTip?: Partial<Record<MediaString, ReactNode>>;
}

export interface MediaPreviewProps {
  className?: string;
  style?: CSSProperties;
  items: { type: MediaString; src: string; alt?: string }[];
  initialIndex?: number;
  visible?: boolean;
  onClose?: () => void;
}
