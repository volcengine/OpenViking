/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../../config-provider";
import { useEffect, useMemo } from "react";

import type { MDRendererLinkProps } from "../../types";
import { LinkType } from "../../types";
import { isSafeUrl } from "../../engine/utils";

export const Link = ({
  href,
  originalHref,
  title,
  children,
  onLinkClick,
  onOpenLink,
  onSendMessage,
  onLinkRender,
  linkPolicy,
  allowedLinkProtocols,
}: MDRendererLinkProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("markdown");
  const destination = originalHref ?? href;
  const parsedUrl = useMemo(() => {
    if (!href) {
      return null;
    }

    try {
      return href.startsWith("/")
        ? new URL(href, "https://local.invalid")
        : new URL(href);
    } catch {
      return null;
    }
  }, [href]);

  const linkType =
    parsedUrl?.protocol === "coco:" ? LinkType.coco : LinkType.normal;
  const safeHref = isSafeUrl(href, allowedLinkProtocols) ? href : undefined;

  useEffect(() => {
    if (!href) {
      return;
    }

    onLinkRender?.({
      url: href,
      parsedUrl,
    });
  }, [href, onLinkRender, parsedUrl]);

  const renderAllowed =
    typeof linkPolicy === "function"
      ? linkPolicy(href ?? "")
      : (linkPolicy ?? true);

  const canRender =
    typeof renderAllowed === "boolean"
      ? renderAllowed
      : renderAllowed.render !== false;

  const callbackNavigation =
    Boolean(onLinkClick) &&
    typeof renderAllowed !== "boolean" &&
    renderAllowed.navigation === "callback";
  const keyboardCallback =
    Boolean(onLinkClick) && (callbackNavigation || !safeHref);

  if (!canRender) {
    return <span className={`${prefixCls}__link-disabled`}>{children}</span>;
  }

  return (
    <a
      href={callbackNavigation ? undefined : safeHref}
      title={title}
      role={keyboardCallback ? "link" : undefined}
      tabIndex={keyboardCallback ? 0 : undefined}
      onKeyDown={
        keyboardCallback
          ? (event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                event.currentTarget.click();
              }
            }
          : undefined
      }
      onAuxClick={
        callbackNavigation ? (event) => event.preventDefault() : undefined
      }
      className={`${prefixCls}__link`}
      rel="noreferrer"
      target="_blank"
      onClick={(event) => {
        const openLink =
          onOpenLink ??
          ((next?: string) =>
            next && window.open(next, "_blank", "noopener,noreferrer"));

        if (callbackNavigation && onLinkClick) {
          event.preventDefault();
          onLinkClick(event, {
            url: destination ?? "",
            parsedUrl,
            exts: { type: linkType },
            openLink,
          });
          return;
        }

        const message = parsedUrl?.searchParams.get("msg");
        if (linkType === LinkType.coco && message) {
          onSendMessage?.(message);
        }
        onLinkClick?.(event, {
          url: destination ?? "",
          parsedUrl,
          exts: { type: linkType },
          openLink,
        });
      }}
    >
      {children}
    </a>
  );
};

export default Link;
