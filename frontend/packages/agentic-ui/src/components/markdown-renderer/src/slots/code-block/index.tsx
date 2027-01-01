/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import clsx from "clsx";
import { useConfig } from "../../../../config-provider";
import { useCallback, useContext, useEffect, useState } from "react";

import useCopy from "../../../../../hooks/use-copy";
import type { MDRendererCodeBlockProps } from "../../types";
import { MDRendererCodeBlockHeaderInnerActionKey as HeaderActionKey } from "../../types";
import { SlotsContext } from "../../ui/runtime-context";
import { LightCodeBlockHighlighter } from "../light-code-block-highlighter";
import { CodeBlockHeader as DefaultCodeBlockHeader } from "../code-block-header";

export const CodeBlock = ({
  className,
  code,
  language,
  meta,
  showHeader = true,
  loading = false,
  dark,
  showDarkSwitch = true,
  showLineNumbers = false,
  defaultExpanded = true,
  onCopyCode,
  onDarkChange,
  onExpandChange,
  onShow,
}: MDRendererCodeBlockProps) => {
  const agenticConfig = useConfig();
  const prefixCls = agenticConfig.getPrefixCls("markdown");

  useEffect(() => {
    onShow?.(language);
  }, [language, onShow]);

  const [expanded, setExpanded] = useState(defaultExpanded);
  const [localDark, setLocalDark] = useState(dark);
  const resolvedDark = localDark ?? agenticConfig.resolvedTheme === "dark";

  const handleDarkChange = useCallback(
    (value: boolean) => {
      setLocalDark(value);
      onDarkChange?.(value);
    },
    [onDarkChange],
  );

  const { copied, copy } = useCopy(1500);

  const slots = useContext(SlotsContext);
  const Highlighter = slots?.CodeBlockHighlighter ?? LightCodeBlockHighlighter;
  const Header = slots?.CodeBlockHeader ?? DefaultCodeBlockHeader;

  const handleCopyClick = useCallback(() => {
    copy(code).then((ok) => {
      if (ok) {
        onCopyCode?.(code, language);
      }
    });
  }, [code, language, copy, onCopyCode]);

  const handleExpandToggle = useCallback(() => {
    setExpanded((prev) => {
      const next = !prev;
      onExpandChange?.(next);
      return next;
    });
  }, [onExpandChange]);

  return (
    <div
      className={clsx(
        `${prefixCls}__code-block`,
        resolvedDark
          ? `${prefixCls}__code-block--dark`
          : `${prefixCls}__code-block--light`,
        className,
      )}
    >
      {showHeader && (
        <Header
          language={language}
          code={code}
          meta={meta}
          loading={loading}
          onCopyCode={onCopyCode}
          onCopyClick={handleCopyClick}
          copied={copied}
          expanded={expanded}
          onExpandToggle={handleExpandToggle}
          dark={resolvedDark}
          defaultDark={resolvedDark}
          onDarkChange={handleDarkChange}
          actions={
            showDarkSwitch
              ? undefined
              : (prev) =>
                  prev.filter((item) => item.key !== HeaderActionKey.DarkSwitch)
          }
        />
      )}
      {expanded && (
        <Highlighter
          code={code}
          language={language}
          dark={resolvedDark}
          showLineNumbers={showLineNumbers}
        />
      )}
    </div>
  );
};

export default CodeBlock;
