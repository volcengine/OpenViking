/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import clsx from "clsx";
import { useConfig } from "../../../../config-provider";
import React, { useEffect, useState } from "react";

import type { MDRendererImageProps } from "../../types";
import { ImageStatus } from "../../types";

export const ImageLight = ({
  src = null,
  onImageClick,
  onImageRender,
  onImageContextMenu,
  onImageMouseEnter,
  imageOptions,
  children,
  placeholder,
  usePlaceholder = false,
}: MDRendererImageProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("markdown");

  const [resolvedSrc, setResolvedSrc] = useState<string | null>(src);
  const [status, setStatus] = useState(ImageStatus.Loading);

  const options = {
    width: 400,
    height: 256,
    objectFit: "cover" as React.CSSProperties["objectFit"],
    objectPosition: "center" as React.CSSProperties["objectPosition"],
    ...imageOptions,
  };

  useEffect(() => {
    let mounted = true;

    const update = async () => {
      if (!src) {
        setResolvedSrc(null);
        return;
      }

      const next =
        options.forceHttps && src.startsWith("http://")
          ? src.replace("http://", "https://")
          : src;

      if (!options.processSrcBeforeLoad) {
        setResolvedSrc(next);
        return;
      }

      try {
        const processed = await options.processSrcBeforeLoad(next);
        if (mounted) {
          setResolvedSrc(processed || next);
        }
      } catch {
        if (mounted) {
          setResolvedSrc(next);
        }
      }
    };

    update();

    return () => {
      mounted = false;
    };
  }, [options.forceHttps, options.processSrcBeforeLoad, src]);

  useEffect(() => {
    onImageRender?.({
      src: resolvedSrc,
      alt: options.alt,
      status,
    });
  }, [onImageRender, options.alt, resolvedSrc, status]);

  if (!resolvedSrc && usePlaceholder) {
    return <>{placeholder ?? null}</>;
  }

  return (
    <div
      className={clsx(
        `${prefixCls}__image-shell`,
        options.centered && `${prefixCls}__image-shell--center`,
      )}
    >
      {children ?? (
        <img
          src={resolvedSrc ?? ""}
          alt={options.alt ?? ""}
          width={options.width}
          height={options.height}
          className={clsx(
            `${prefixCls}__image`,
            options.squareContainer && `${prefixCls}__image--square`,
          )}
          style={{
            objectFit: options.objectFit,
            objectPosition: options.objectPosition,
          }}
          onClick={(event) => {
            const payload = {
              src: resolvedSrc,
              alt: options.alt,
              status,
            };
            onImageClick?.(event, payload);
          }}
          onContextMenu={onImageContextMenu}
          onMouseEnter={onImageMouseEnter}
          onLoad={() => setStatus(ImageStatus.Success)}
          onError={() => setStatus(ImageStatus.Failed)}
        />
      )}
      {options.showTitle && options.alt ? (
        <div className={`${prefixCls}__image-title`}>{options.alt}</div>
      ) : null}
    </div>
  );
};

export default ImageLight;
