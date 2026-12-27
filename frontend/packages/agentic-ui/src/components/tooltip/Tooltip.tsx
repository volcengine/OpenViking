/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";
import { useConfig } from "../config-provider";

import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import clsx from "clsx";
import React from "react";

export function TooltipProvider({
  delayDuration = 0,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Provider>) {
  return (
    <TooltipPrimitive.Provider
      data-slot="tooltip-provider"
      delayDuration={delayDuration}
      {...props}
    />
  );
}

export function Tooltip({
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Root>) {
  return (
    <TooltipProvider>
      <TooltipPrimitive.Root data-slot="tooltip" {...props} />
    </TooltipProvider>
  );
}

export function TooltipTrigger({
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Trigger>) {
  return <TooltipPrimitive.Trigger data-slot="tooltip-trigger" {...props} />;
}

export function TooltipContent({
  className,
  sideOffset = 0,
  children,
  showArrow = true,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Content> & {
  showArrow?: boolean;
}) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("tooltip");
  const [container, setContainer] = React.useState<HTMLElement>();
  React.useEffect(() => {
    setContainer(agenticConfig.getPopupContainer());
  }, [agenticConfig.getPopupContainer]);

  return (
    <TooltipPrimitive.Portal container={container}>
      <TooltipPrimitive.Content
        data-slot="tooltip-content"
        sideOffset={sideOffset}
        className={clsx(`${prefixCls}-tooltip-1`, "", className)}
        {...props}
      >
        {children}
        {showArrow && (
          <TooltipPrimitive.Arrow className={`${prefixCls}-tooltip-3`} />
        )}
      </TooltipPrimitive.Content>
    </TooltipPrimitive.Portal>
  );
}
