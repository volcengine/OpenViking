/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../config-provider";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent,
} from "react";
import cn from "clsx";

import type { ConversationAction } from "./interface";

interface ActionMenuProps<T> {
  actions: ConversationAction<T>[];
  record: T;
  visible: boolean;
}

export function ActionMenu<T>({
  actions,
  record,
  visible,
}: ActionMenuProps<T>) {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("conversation");

  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const handleTriggerClick = useCallback((e: MouseEvent) => {
    e.stopPropagation();
    setOpen((prev) => !prev);
  }, []);

  useEffect(() => {
    if (!open) return;

    function handleClickOutside(e: globalThis.MouseEvent) {
      if (
        menuRef.current &&
        !menuRef.current.contains(e.target as Node) &&
        triggerRef.current &&
        !triggerRef.current.contains(e.target as Node)
      ) {
        setOpen(false);
      }
    }

    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [open]);

  useEffect(() => {
    if (!visible) {
      setOpen(false);
    }
  }, [visible]);

  const handleItemClick = useCallback(
    (action: ConversationAction<T>, e: MouseEvent) => {
      e.stopPropagation();
      if (action.disabled) return;
      action.onClick?.(record);
      setOpen(false);
    },
    [record],
  );

  if (!actions.length) return null;

  return (
    <div className={`${prefixCls}-item-actions`}>
      <button
        ref={triggerRef}
        type="button"
        className={cn(`${prefixCls}-action-trigger`, {
          [`${prefixCls}-action-trigger-visible`]: visible || open,
        })}
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label="更多操作"
        onClick={handleTriggerClick}
      >
        <MoreIcon />
      </button>
      {open && (
        <div ref={menuRef} className={`${prefixCls}-action-menu`} role="menu">
          {actions.map((action) => (
            <button
              type="button"
              key={action.key}
              role="menuitem"
              disabled={action.disabled}
              className={cn(`${prefixCls}-action-menu-item`, {
                [`${prefixCls}-action-menu-item-danger`]: action.danger,
                [`${prefixCls}-action-menu-item-disabled`]: action.disabled,
              })}
              onClick={(e) => handleItemClick(action, e)}
            >
              {action.icon && (
                <span className={`${prefixCls}-action-menu-item-icon`}>
                  {action.icon}
                </span>
              )}
              <span>{action.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function MoreIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <circle cx="3.5" cy="8" r="1.25" fill="currentColor" />
      <circle cx="8" cy="8" r="1.25" fill="currentColor" />
      <circle cx="12.5" cy="8" r="1.25" fill="currentColor" />
    </svg>
  );
}
