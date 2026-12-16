/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";
import { useConfig } from "../config-provider";

import clsx from "clsx";
import { LinkIcon } from "lucide-react";
import React, { useState } from "react";

import { EllipsisText } from "../ellipsis-text";
import { Tooltip, TooltipContent, TooltipTrigger } from "../tooltip";
import { CloseCircleIcon, IconFile, IconPDF } from "./icon";
import { ResourceType, type ResourceCardProps } from "./types";

const ResourceIcon = ({ type }: { type?: ResourceType }) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("resource-card");
  const props = {
    className: `${prefixCls}-resource-card-1`,
  };

  switch (type) {
    case ResourceType.Link:
      return (
        <LinkIcon
          {...props}
          className={agenticConfig.getPrefixCls(
            "resource-card-resource-card-appearance-1",
          )}
        />
      );
    case ResourceType.PDF:
      return <IconPDF {...props} />;
    default:
      return <IconFile {...props} />;
  }
};

const ResourceCard = ({
  className,
  style,
  url,
  icon,
  title,
  type,
  closable,
  onClose,
  previewEnabled,
  previewTip,
  onPreview,
}: ResourceCardProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("resource-card");

  const [isEllipsis, setIsEllipsis] = useState(false);

  const aTagProps: React.AnchorHTMLAttributes<HTMLAnchorElement> = {
    href: url,
    rel: "noopener noreferrer",
    target: type === ResourceType.Link ? "_blank" : "_self",
  };
  function onClick(e: React.UIEvent) {
    if (previewEnabled && onPreview) {
      onPreview(e);
    }
  }

  return (
    <div className={clsx(`${prefixCls}-resource-card-2`, className)}>
      <Tooltip>
        <TooltipTrigger asChild>
          {previewEnabled && url && !onPreview ? (
            <a
              className={`${prefixCls}-resource-card-3`}
              style={style}
              {...aTagProps}
            >
              {icon || <ResourceIcon type={type} />}
              <div className={`${prefixCls}-resource-card-4`}>
                {typeof title === "string" ? (
                  <EllipsisText
                    className={`${prefixCls}-resource-card-5`}
                    text={title}
                    showTooltip={false}
                    onEllipsisChange={setIsEllipsis}
                  />
                ) : (
                  title
                )}
                <EllipsisText
                  className={`${prefixCls}-resource-card-6`}
                  text={(type || "").toUpperCase()}
                  showTooltip={false}
                />
              </div>
              {previewEnabled && Boolean(previewTip) && (
                <div className={`${prefixCls}-resource-card-7`}>
                  {previewTip}
                </div>
              )}
            </a>
          ) : (
            <div
              className={`${prefixCls}-resource-card-8`}
              style={style}
              onClick={onClick}
              onTouchEnd={onClick}
            >
              {icon || <ResourceIcon type={type} />}
              <div className={`${prefixCls}-resource-card-9`}>
                {typeof title === "string" ? (
                  <EllipsisText
                    className={`${prefixCls}-resource-card-10`}
                    text={title}
                    showTooltip={false}
                    onEllipsisChange={setIsEllipsis}
                  />
                ) : (
                  title
                )}
                <EllipsisText
                  className={`${prefixCls}-resource-card-11`}
                  text={(type || "").toUpperCase()}
                  showTooltip={false}
                />
              </div>
              {previewEnabled && Boolean(previewTip) && (
                <div className={`${prefixCls}-resource-card-12`}>
                  {previewTip}
                </div>
              )}
            </div>
          )}
        </TooltipTrigger>
        {isEllipsis && typeof title === "string" && (
          <TooltipContent>{title}</TooltipContent>
        )}
      </Tooltip>
      {closable && (
        <CloseCircleIcon
          className={`${prefixCls}-resource-card-13`}
          onClick={onClose}
          onTouchEnd={(e: React.TouchEvent<SVGSVGElement>) => {
            e.preventDefault();
            onClose?.();
          }}
        />
      )}
    </div>
  );
};

ResourceCard.displayName = "ResourceCard";

export default ResourceCard;
