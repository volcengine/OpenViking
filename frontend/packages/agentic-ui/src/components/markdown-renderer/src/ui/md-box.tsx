/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import clsx from "clsx";
import { useConfig } from "../../../config-provider";
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
} from "react";

import type { Root as MdastRoot } from "mdast";

import type {
  MDRendererController,
  MDRendererProps,
  MDRendererStyle,
} from "../types";
import { normalizeTextSlots } from "../text-slots";
import { DEFAULT_TRANSLATE } from "../types";
import { useI18n } from "../../../../i18n";
import { enhanceCopyEvent } from "../engine/copy";
import { buildHopParams } from "../engine/hop";
import { applyTailMarkers } from "../engine/tail-markers";
import { parseMarkdown } from "../engine/pipeline";
import { isRTLText } from "../engine/rtl";
import { useSmoothText } from "../engine/smooth";
import { renderRichTree, resolveSlots } from "./render";
import { RuntimeContext, SlotsContext } from "./runtime-context";

const emptyInsertedElements: NonNullable<MDRendererProps["insertedElements"]> =
  [];
const emptyTextSlots: NonNullable<MDRendererProps["textSlots"]> = [];

type TableSpilloverRootAttributes = {
  "data-table-spillover": "true" | undefined;
  "data-table-spillover-force-disable": "true" | undefined;
};

const buildTableSpilloverRootProps = (
  tableSpillover: MDRendererProps["tableSpillover"],
) => {
  if (tableSpillover === undefined) {
    return {
      attributes: undefined,
      style: undefined,
    };
  }

  const attributes: TableSpilloverRootAttributes = {
    "data-table-spillover": undefined,
    "data-table-spillover-force-disable": undefined,
  };
  const styleVars: MDRendererStyle = {};

  if (typeof tableSpillover === "boolean") {
    if (tableSpillover) {
      attributes["data-table-spillover"] = "true";
    } else {
      attributes["data-table-spillover-force-disable"] = "true";
    }

    return {
      attributes,
      style: undefined,
    };
  }

  const forceDisabled =
    tableSpillover.forceDisabled || tableSpillover.enabled === false;

  if (forceDisabled) {
    attributes["data-table-spillover-force-disable"] = "true";
  } else {
    attributes["data-table-spillover"] = "true";
  }

  if (tableSpillover.outerInlineSize) {
    styleVars["--md-box-table-spillover-outer-inline-size"] =
      tableSpillover.outerInlineSize;
  }

  if (tableSpillover.innerInlineSize) {
    styleVars["--md-box-table-spillover-inner-inline-size"] =
      tableSpillover.innerInlineSize;
  }

  if (tableSpillover.outsidePaddingInlineStart) {
    styleVars["--md-box-table-spillover-outside-padding-inline-start"] =
      tableSpillover.outsidePaddingInlineStart;
  }

  if (tableSpillover.outsidePaddingInlineEnd) {
    styleVars["--md-box-table-spillover-outside-padding-inline-end"] =
      tableSpillover.outsidePaddingInlineEnd;
  }

  if (tableSpillover.insidePaddingInlineEnd) {
    styleVars["--md-box-table-spillover-inside-padding-inline-end"] =
      tableSpillover.insidePaddingInlineEnd;
  }

  return {
    attributes,
    style: Object.keys(styleVars).length ? styleVars : undefined,
  };
};

export const MDRenderer = forwardRef<MDRendererController, MDRendererProps>(
  function MDRenderer(
    {
      className,
      style,
      markdown,
      theme = "default",
      eventCallbacks,
      showIndicator = false,
      showEllipsis = false,
      smooth = false,
      parsing,
      textSlots = emptyTextSlots,
      insertedElements = emptyInsertedElements,
      imageOptions,
      mermaidOptions,
      autoFitRTL = false,
      codeBarConfig,
      showCodeLineNumbers,
      defaultCodeBlockExpanded,
      tableSpillover,
      adjacentCodeAsGroup = true,
      forceBrInterSpacing = false,
      enhancedCopy = false,
      linkPolicy,
      allowedLinkProtocols,
      slots,
      translate,
      catchSlotsError = true,
      astPlugins,
      sourcePlugins,
      renderHtml,
      renderRawHtml,
      renderDataSlot,
      onAstChange,
      onHop,
      onFinished,
      ...rest
    },
    ref,
  ) {
    const agenticConfig = useConfig();
    const prefixCls = agenticConfig.getPrefixCls("markdown");
    const mode = agenticConfig.resolvedTheme;

    // Destructure parsing options with defaults
    const {
      breaks = true,
      autoSpacing = true,
      autolink = true,
      footnote = true,
      dollarMath = true,
      latexMath = true,
      indentedCode = false,
      autoFixSyntax = true,
      smartypants = false,
      enabledHtmlTags = false,
    } = parsing ?? {};

    const rootRef = useRef<HTMLDivElement>(null);
    const previousAstRef = useRef<MdastRoot | undefined>(undefined);
    const previousRenderedTextRef = useRef("");
    const lastFinishedSignatureRef = useRef<string | undefined>(undefined);
    const onAstChangeRef = useRef(onAstChange);
    const onHopRef = useRef(onHop);
    const onFinishedRef = useRef(onFinished);

    onAstChangeRef.current = onAstChange;
    onHopRef.current = onHop;
    onFinishedRef.current = onFinished;

    const smoothState = useSmoothText(markdown, smooth);

    const effectiveFix = useMemo(
      () =>
        autoFixSyntax === true
          ? { autoFixEnding: false, imageEmphasisTitle: false }
          : autoFixSyntax,
      [autoFixSyntax],
    );

    const normalizedTextSlots = useMemo(
      () => normalizeTextSlots(markdown, textSlots),
      [markdown, textSlots],
    );
    const resolvedInsertedElements = useMemo(
      () =>
        normalizedTextSlots.length
          ? [...insertedElements, ...normalizedTextSlots]
          : insertedElements,
      [insertedElements, normalizedTextSlots],
    );

    const artifacts = useMemo(
      () =>
        parseMarkdown({
          markdown: smoothState.text,
          autoFixSyntax: effectiveFix,
          insertedElements: resolvedInsertedElements,
          smartypants,
          sourcePlugins,
          astPlugins,
          autoSpacing,
          breaks,
          autolink,
          enabledHtmlTags,
          footnote,
          dollarMath,
          latexMath,
          indentedCode,
          enableDataSlot: Boolean(renderDataSlot),
          allowedLinkProtocols,
        }),
      [
        smoothState.text,
        effectiveFix,
        resolvedInsertedElements,
        smartypants,
        sourcePlugins,
        astPlugins,
        autoSpacing,
        breaks,
        autolink,
        enabledHtmlTags,
        footnote,
        dollarMath,
        latexMath,
        indentedCode,
        renderDataSlot,
        allowedLinkProtocols,
      ],
    );

    // Precedence: hardcoded English defaults → provider catalog → consumer prop.
    // Later spreads win, so the `translate` prop keeps overriding any Provider
    // value — preserving the existing per-instance override contract.
    const { messages } = useI18n();
    const mergedTranslate = useMemo(
      () => ({
        ...DEFAULT_TRANSLATE,
        ...messages.markdownStream,
        ...(translate ?? {}),
      }),
      [messages, translate],
    );
    const displayHtmlAst = useMemo(
      () =>
        applyTailMarkers(artifacts.htmlAst, {
          showEllipsis,
          showIndicator,
        }),
      [artifacts.htmlAst, showEllipsis, showIndicator],
    );

    const mergedSlots = useMemo(() => resolveSlots(slots), [slots]);
    const tableSpilloverRootProps = useMemo(
      () => buildTableSpilloverRootProps(tableSpillover),
      [tableSpillover],
    );
    const rootStyle = useMemo(
      () =>
        tableSpilloverRootProps.style
          ? { ...style, ...tableSpilloverRootProps.style }
          : style,
      [style, tableSpilloverRootProps.style],
    );
    const rtl = autoFitRTL ? isRTLText(smoothState.text) : false;
    const hasOnHop = Boolean(onHop);
    const hasOnFinished = Boolean(onFinished);

    useEffect(() => {
      onAstChangeRef.current?.(artifacts.markdownAst);
    }, [artifacts.markdownAst]);

    useEffect(() => {
      if (!hasOnHop) {
        previousAstRef.current = artifacts.markdownAst;
        previousRenderedTextRef.current = rootRef.current?.textContent ?? "";
        return;
      }

      const renderedText = rootRef.current?.textContent ?? "";
      onHopRef.current?.(
        buildHopParams({
          ast: artifacts.markdownAst,
          prevAst: previousAstRef.current,
          renderedText,
          prevRenderedText: previousRenderedTextRef.current,
        }),
      );

      previousAstRef.current = artifacts.markdownAst;
      previousRenderedTextRef.current = renderedText;
    }, [artifacts.markdownAst, hasOnHop]);

    useEffect(() => {
      if (!hasOnFinished || smoothState.text !== markdown) {
        return;
      }

      const signature = `${markdown}\u0000${artifacts.source}`;
      if (lastFinishedSignatureRef.current === signature) {
        return;
      }

      lastFinishedSignatureRef.current = signature;
      onFinishedRef.current?.();
    }, [artifacts.source, hasOnFinished, markdown, smoothState.text]);

    useImperativeHandle(
      ref,
      () => ({
        getRootElement: () => rootRef.current,
        flushSmoothCursor: smoothState.flushCursor,
      }),
      [smoothState.flushCursor],
    );

    // Memoize rendered content so the expensive AST→React conversion only runs
    // when the AST or environment configuration actually changes.
    const content = useMemo(
      () =>
        renderRichTree(displayHtmlAst, {
          slots: mergedSlots,
          eventCallbacks,
          insertedElements: resolvedInsertedElements,
          imageOptions,
          mermaidOptions,
          codeBarConfig,
          adjacentCodeAsGroup,
          forceBrInterSpacing,
          linkPolicy,
          allowedLinkProtocols,
          renderHtml,
          renderRawHtml,
          renderDataSlot,
          catchSlotsError,
          showCodeLineNumbers,
          defaultCodeBlockExpanded,
        }),
      [
        displayHtmlAst,
        mergedSlots,
        eventCallbacks,
        resolvedInsertedElements,
        imageOptions,
        mermaidOptions,
        codeBarConfig,
        adjacentCodeAsGroup,
        forceBrInterSpacing,
        linkPolicy,
        allowedLinkProtocols,
        renderHtml,
        renderRawHtml,
        renderDataSlot,
        catchSlotsError,
        showCodeLineNumbers,
        defaultCodeBlockExpanded,
      ],
    );

    return (
      <RuntimeContext.Provider value={{ mode, translate: mergedTranslate }}>
        <SlotsContext.Provider value={mergedSlots}>
          <div
            {...rest}
            {...(tableSpilloverRootProps.attributes ?? {})}
            ref={rootRef}
            dir={rtl ? "rtl" : "ltr"}
            className={clsx(
              prefixCls,
              mode === "dark" && `${prefixCls}--dark`,
              theme === "samantha" && `${prefixCls}--theme-samantha`,
              className,
            )}
            style={rootStyle}
            onCopy={enhancedCopy ? enhanceCopyEvent : undefined}
          >
            {content}
          </div>
        </SlotsContext.Provider>
      </RuntimeContext.Provider>
    );
  },
);
