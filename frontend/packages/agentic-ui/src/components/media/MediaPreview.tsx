/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";
import { useConfig } from "../config-provider";

import { clsx } from "clsx";
import { ChevronLeftIcon, ChevronRightIcon, XIcon } from "lucide-react";
import React, { useEffect } from "react";
import { createPortal } from "react-dom";
import scrollIntoView from "scroll-into-view-if-needed";

import useMediaPreview from "../../hooks/useMediaPreview";
import Video from "./Video";
import VideoError from "./VideoError";
import { MediaPreviewProps, MediaType } from "./types";

const MediaPreview: React.FC<MediaPreviewProps> = ({
  visible,
  className,
  style,
  items,
  initialIndex,
  onClose,
}) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("media");

  const { total, currentIndex, handleNext, handlePrev, handleSetIndex } =
    useMediaPreview({
      items,
      ...(initialIndex !== undefined ? { initialIndex } : {}),
    });
  const mediasPreviewWrapperRef = React.useRef<(HTMLDivElement | null)[]>([]);
  const scrollContainerRef = React.useRef<HTMLDivElement | null>(null);
  const [isMounted, setIsMounted] = React.useState(false);
  const [show, setShow] = React.useState(false);

  const videoRefs = React.useRef<(HTMLVideoElement | null)[]>([]);

  React.useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "ArrowLeft") {
        handlePrev();
      } else if (e.key === "ArrowRight") {
        handleNext();
      } else if (e.key === "Escape") {
        // 点击 ESC 关闭预览
        onClose?.();
      }
    };

    if (visible) {
      window.addEventListener("keydown", handleKeyDown);
    }

    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [visible, handlePrev, handleNext, onClose]);

  useEffect(() => {
    if (show && mediasPreviewWrapperRef.current[currentIndex]) {
      scrollIntoView(mediasPreviewWrapperRef.current[currentIndex], {
        inline: "center",
        behavior: "smooth",
        block: "nearest",
        boundary: scrollContainerRef.current,
      });
    }
  }, [currentIndex, show]);

  React.useEffect(() => {
    let mountTimer: NodeJS.Timeout;
    let unmountTimer: NodeJS.Timeout;

    if (visible) {
      setIsMounted(true);
      mountTimer = setTimeout(() => {
        setShow(true);
      }, 10);
    } else {
      setShow(false);
      unmountTimer = setTimeout(() => {
        setIsMounted(false);
      }, 200);
    }

    return () => {
      clearTimeout(mountTimer);
      clearTimeout(unmountTimer);
    };
  }, [visible]);

  React.useEffect(() => {
    videoRefs.current.forEach((video, index) => {
      if (video && index !== currentIndex) {
        video.pause();
      }
    });
  }, [currentIndex]);

  const closePrview = () => {
    onClose?.();
  };

  const isFirst = currentIndex === 0;
  const isLast = currentIndex === total - 1;
  const onlyOneMedia = items.length === 1;

  if (!isMounted) {
    return null;
  }

  return createPortal(
    <div
      className={clsx(
        `${prefixCls}-media-preview-1`,
        show ? `${prefixCls}-media-preview-2` : `${prefixCls}-media-preview-3`,
      )}
      onClick={closePrview}
    >
      <div
        className={`${prefixCls}-media-preview-4`}
        onClick={(e) => e.stopPropagation()}
      >
        {items.map((media, index) => {
          const isVisible = currentIndex === index;
          if (media.type === MediaType.Image) {
            return (
              <img
                key={index}
                className={clsx(
                  `${prefixCls}-media-preview-5`,
                  {
                    [`${prefixCls}-media-preview-6`]: !isVisible,
                  },
                  className,
                )}
                style={style}
                src={media.src}
                alt={media.alt}
              />
            );
          }
          return (
            <div
              key={index}
              className={clsx(`${prefixCls}-media-preview-7`, {
                [`${prefixCls}-media-preview-8`]: !isVisible,
              })}
            >
              <Video
                ref={(el) => {
                  videoRefs.current[index] = el;
                }}
                className={clsx(`${prefixCls}-media-preview-9`, className)}
                style={style}
                src={media.src}
                controls
              />
            </div>
          );
        })}
      </div>

      <div
        className={`${prefixCls}-media-preview-10`}
        onClick={(e) => {
          e.stopPropagation();
          closePrview();
        }}
      >
        <XIcon />
      </div>

      {!onlyOneMedia && (
        <>
          <button
            className={clsx(`${prefixCls}-media-preview-11`, {
              [`${prefixCls}-media-preview-12`]: isFirst,
            })}
            onClick={(e) => {
              e.stopPropagation();
              handlePrev();
            }}
            disabled={isFirst}
          >
            <ChevronLeftIcon width="40" height="40" />
          </button>

          <button
            className={clsx(`${prefixCls}-media-preview-13`, {
              [`${prefixCls}-media-preview-14`]: isLast,
            })}
            onClick={(e) => {
              e.stopPropagation();
              handleNext();
            }}
            disabled={isLast}
          >
            <ChevronRightIcon width="40" height="40" />
          </button>

          <div
            className={`${prefixCls}-media-preview-15`}
            onClick={(e) => e.stopPropagation()}
            ref={scrollContainerRef}
          >
            <div className={`${prefixCls}-media-preview-16`}>
              {items.map((media, index) => (
                <div
                  key={index}
                  ref={(node) => {
                    mediasPreviewWrapperRef.current[index] = node;
                  }}
                  className={clsx(`${prefixCls}-media-preview-17`, {
                    [`${prefixCls}-media-preview-18`]: currentIndex === index,
                  })}
                  onClick={() => handleSetIndex(index)}
                  onKeyDown={() => {}}
                  role="button"
                  tabIndex={0}
                >
                  {media.type === MediaType.Image ? (
                    <img
                      src={media.src}
                      alt={media.alt}
                      className={`${prefixCls}-media-preview-19`}
                    />
                  ) : (
                    <Video
                      src={media.src}
                      errorNode={
                        <VideoError
                          icon={null}
                          className={`${prefixCls}-media-preview-20`}
                        ></VideoError>
                      }
                      className={`${prefixCls}-media-preview-21`}
                    />
                  )}
                </div>
              ))}
            </div>
          </div>
        </>
      )}
    </div>,
    agenticConfig.getPopupContainer(),
  );
};

export default MediaPreview;
