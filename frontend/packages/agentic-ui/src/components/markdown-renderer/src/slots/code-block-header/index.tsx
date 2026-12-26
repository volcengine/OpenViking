/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import clsx from "clsx";
import { useConfig } from "../../../../config-provider";
import React, { useState } from "react";
import { Check, ChevronDown, Copy, Moon, Sun } from "lucide-react";

import type { MDRendererCodeBlockHeaderProps } from "../../types";
import { MDRendererCodeBlockHeaderInnerActionKey as HeaderActionKey } from "../../types";
import { useRuntimeContext } from "../../ui/runtime-context";

export const CodeBlockHeader = ({
  language,
  code,
  loading,
  dark: controlledDark,
  defaultDark = false,
  expanded = true,
  copied = false,
  left,
  actions,
  onCopyCode,
  onCopyClick,
  onExpandToggle,
  onDarkChange,
}: MDRendererCodeBlockHeaderProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("markdown");

  const { translate } = useRuntimeContext();
  const [localDark, setLocalDark] = useState(defaultDark);
  const dark = controlledDark ?? localDark;
  const defaultActions = [
    { key: HeaderActionKey.Copy, target: null },
    { key: HeaderActionKey.DarkSwitch, target: null },
    { key: HeaderActionKey.Expand, target: null },
  ];

  const resolvedActions =
    typeof actions === "function"
      ? actions(defaultActions)
      : actions
        ? [...defaultActions, ...actions]
        : defaultActions;

  const renderInnerAction = (key: HeaderActionKey) => {
    switch (key) {
      case HeaderActionKey.Copy:
        return (
          <button
            key={key}
            type="button"
            className={clsx(
              `${prefixCls}__code-action`,
              `${prefixCls}__code-action--icon`,
              copied && `${prefixCls}__code-action--copied`,
            )}
            disabled={loading}
            title={copied ? translate.copiedTitle : translate.copyTitle}
            aria-label={copied ? translate.copiedTitle : translate.copyTitle}
            onClick={() => {
              if (onCopyClick) {
                onCopyClick();
              } else {
                onCopyCode?.(code, language);
              }
            }}
          >
            {copied ? <Check size={16} /> : <Copy size={16} />}
          </button>
        );
      case HeaderActionKey.DarkSwitch:
        return (
          <button
            key={key}
            type="button"
            className={`${prefixCls}__code-action ${prefixCls}__code-action--icon`}
            title={dark ? "Light" : "Dark"}
            aria-label={dark ? "Light" : "Dark"}
            onClick={() => {
              const next = !dark;
              if (controlledDark === undefined) {
                setLocalDark(next);
              }
              onDarkChange?.(next);
            }}
          >
            {dark ? <Sun size={16} /> : <Moon size={16} />}
          </button>
        );
      case HeaderActionKey.Expand:
        return (
          <button
            key={key}
            type="button"
            className={`${prefixCls}__code-action ${prefixCls}__code-action--icon`}
            title={expanded ? translate.collapseTitle : translate.expandTitle}
            aria-label={
              expanded ? translate.collapseTitle : translate.expandTitle
            }
            aria-expanded={expanded}
            onClick={() => onExpandToggle?.()}
          >
            <ChevronDown
              size={16}
              className={clsx(
                `${prefixCls}__code-expand`,
                !expanded && `${prefixCls}__code-expand--collapsed`,
              )}
            />
          </button>
        );
      default:
        return null;
    }
  };

  return (
    <div
      className={clsx(
        `${prefixCls}__code-header`,
        expanded && `${prefixCls}__code-header--expanded`,
      )}
    >
      <div className={`${prefixCls}__code-header-left`}>
        {left}
        <span className={`${prefixCls}__code-language`}>
          {language || "text"}
        </span>
      </div>
      <div className={`${prefixCls}__code-header-actions`}>
        {resolvedActions?.map((action) => {
          if (React.isValidElement(action.target)) {
            return (
              <React.Fragment key={action.key}>{action.target}</React.Fragment>
            );
          }
          if (action.target === null) {
            return renderInnerAction(action.key as HeaderActionKey);
          }
          return null;
        })}
      </div>
    </div>
  );
};

export default CodeBlockHeader;
