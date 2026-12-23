/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";
import { useConfig } from "../config-provider";

import { clsx } from "clsx";
import React, { useMemo } from "react";

import { ReactComponent as VideoErrorIcon } from "../../assets/media/video-error.svg";
import { useT } from "../../i18n";

type VideoErrorProps = {
  description?: string | null;
  className?: string;
  icon?: React.ReactNode;
};

const VideoError = function (props: VideoErrorProps) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("media");

  const { description, className = "", icon } = props;
  const t = useT("media");
  // `description === null` explicitly hides the copy; only fall through to
  // the localized default when the caller omitted the prop entirely.
  const resolvedDescription =
    description === undefined ? t("videoError.description") : description;
  const iconNode = useMemo(() => {
    if (icon !== undefined) {
      return icon;
    }
    return <VideoErrorIcon />;
  }, [icon]);

  return (
    <div className={clsx(`${prefixCls}-video-error-1`, className)}>
      <div>{iconNode}</div>
      {resolvedDescription && (
        <div className={`${prefixCls}-video-error-2`}>
          {resolvedDescription}
        </div>
      )}
    </div>
  );
};

export default VideoError;
