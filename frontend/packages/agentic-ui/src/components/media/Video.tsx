/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";
import { useConfig } from "../config-provider";

import { forwardRef, ReactNode, SyntheticEvent, useState } from "react";

import VideoError from "./VideoError";

type VideoProps = Omit<React.VideoHTMLAttributes<HTMLVideoElement>, "src"> & {
  src: string;
  errorNode?: ReactNode;
};

const Video = function (props: VideoProps, ref: React.Ref<HTMLVideoElement>) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("media");

  const { onError, src, className, style, errorNode, ...rest } = props;
  const [hasError, setHasError] = useState(false);

  function handleError(e: unknown) {
    setHasError(true);
    if (onError) {
      onError(e as SyntheticEvent<HTMLVideoElement, Event>);
    }
  }
  if (hasError) {
    if (errorNode) {
      return errorNode;
    }

    return <VideoError className={`${prefixCls}-video-1`} />;
  }

  return (
    <video
      ref={ref}
      onError={handleError}
      className={className}
      style={style}
      {...rest}
    >
      <source src={src} />
    </video>
  );
};

export default forwardRef<HTMLVideoElement, VideoProps>(Video);
