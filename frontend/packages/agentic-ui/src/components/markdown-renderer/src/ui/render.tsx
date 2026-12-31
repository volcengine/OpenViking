/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import React from "react";
import type { Element, ElementContent, Root } from "hast";
import { toString as hastToString } from "hast-util-to-string";

import type {
  CodeBarBaseConfig,
  ElementEventCallbacks,
  ImageOptions,
  InsertedElementItem,
  MDRendererCommonSlotsType,
  MDRendererLinkCustomLinkAllowed,
  MDRendererProps,
  MDRendererSlots,
  MDRendererSlotsErrorFallbackProps,
  MDRendererSlotsWithRequired,
  RenderDataSlotType,
  RenderHtmlType,
  RenderRawHtmlType,
} from "../types";
import { defaultSlots } from "./default-slots";
import { TAIL_MARKER_TAG } from "../engine/tail-markers";
import { readInsertedElement } from "../engine/insertions";
import { isSafeUrl, serializeHastNode } from "../engine/utils";

const HIDE_HEADER_LANGUAGES = ["result", "stderr", "stdout"];
const VOID_HTML_ELEMENTS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const isElementNode = (
  node: ElementContent | undefined,
  tagName?: string,
): node is Element =>
  Boolean(
    node &&
      node.type === "element" &&
      (tagName ? node.tagName === tagName : true),
  );

const getClassNames = (element: Element): string[] => {
  const value: unknown = element.properties?.className;

  if (Array.isArray(value)) {
    return value.map(String);
  }

  if (typeof value === "string") {
    return value.split(/\s+/).filter(Boolean);
  }

  return [];
};

const getStringProp = (element: Element, key: string) => {
  const value =
    element.properties?.[key] ??
    element.properties?.[
      key.replace(/-([a-z])/g, (_, char) => char.toUpperCase())
    ];

  return value === undefined || value === null ? undefined : String(value);
};

const hasClassName = (element: Element, className: string) =>
  getClassNames(element).includes(className);

// hast camelCases DOM attributes (e.g. `data-footnotes` -> `dataFootnotes`,
// `aria-hidden` -> `ariaHidden`). React only accepts `data-*`/`aria-*` in their
// hyphenated form, so normalize those keys back. Standard React props
// (className, htmlFor, tabIndex, colSpan, ...) are understood by React as-is and
// are left untouched.
const normalizePropName = (key: string) => {
  if (/^(data|aria)[A-Z]/.test(key)) {
    return key.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
  }

  return key;
};

const getReactProps = (element: Element) => {
  const props: Record<string, unknown> = {};

  Object.entries(element.properties ?? {}).forEach(([key, value]) => {
    if (value === undefined) {
      return;
    }

    if (key === "className" && Array.isArray(value)) {
      props.className = value.join(" ");
      return;
    }

    props[normalizePropName(key)] = value;
  });

  return props;
};

const inferLinkRule = (
  linkPolicy: MDRendererLinkCustomLinkAllowed | undefined,
  href: string,
) => {
  if (typeof linkPolicy === "function") {
    return linkPolicy(href);
  }

  return linkPolicy ?? true;
};

type RenderEnvironment = {
  slots: MDRendererSlotsWithRequired;
  eventCallbacks?: ElementEventCallbacks;
  insertedElements?: InsertedElementItem[];
  imageOptions?: ImageOptions;
  mermaidOptions?: MDRendererProps["mermaidOptions"];
  codeBarConfig?: MDRendererProps["codeBarConfig"];
  adjacentCodeAsGroup: boolean;
  forceBrInterSpacing?: boolean;
  linkPolicy?: MDRendererLinkCustomLinkAllowed;
  allowedLinkProtocols?: readonly string[];
  renderHtml?: RenderHtmlType;
  renderRawHtml?: RenderRawHtmlType;
  renderDataSlot?: RenderDataSlotType;
  catchSlotsError: boolean;
  showCodeLineNumbers?: boolean;
  defaultCodeBlockExpanded?: boolean;
};

type SlotBoundaryState = {
  error?: unknown;
};

// biome-ignore lint/style/useReactFunctionComponents: React error boundaries require a class component.
class SlotBoundary extends React.Component<
  {
    slotType: MDRendererCommonSlotsType;
    slotProps?: unknown;
    fallback: React.ComponentType<MDRendererSlotsErrorFallbackProps> | null;
    children: React.ReactNode;
  },
  SlotBoundaryState
> {
  state: SlotBoundaryState = {};

  static getDerivedStateFromError(error: unknown) {
    return { error };
  }

  render() {
    if (this.state.error) {
      const Fallback = this.props.fallback;
      return Fallback ? (
        <Fallback
          type={this.props.slotType}
          props={this.props.slotProps}
          error={this.state.error}
          onReset={() => this.setState({ error: undefined })}
        />
      ) : null;
    }

    return this.props.children;
  }
}

const renderSlot = <Props extends object>(
  env: RenderEnvironment,
  slotType: MDRendererCommonSlotsType,
  props: Props,
) => {
  const Target = env.slots[slotType] as React.ComponentType<Props> | null;
  if (!Target) {
    return null;
  }

  const child = <Target {...props} />;
  const wrapped = env.slots.SlotsWrapper ? (
    <env.slots.SlotsWrapper type={slotType} props={props}>
      {child}
    </env.slots.SlotsWrapper>
  ) : (
    child
  );

  if (!env.catchSlotsError) {
    return wrapped;
  }

  return (
    <SlotBoundary
      slotType={slotType}
      slotProps={props}
      fallback={env.slots.SlotsErrorFallback}
    >
      {wrapped}
    </SlotBoundary>
  );
};

type ParsedCodeBlock = {
  code: string;
  language: string;
  meta?: string;
  classes: string[];
  streamStatus: "loading" | "done";
};

const parsedCodeBlockCache = new WeakMap<Element, ParsedCodeBlock | null>();

const parseCodeBlock = (element: Element): ParsedCodeBlock | null => {
  if (parsedCodeBlockCache.has(element)) {
    return parsedCodeBlockCache.get(element) ?? null;
  }

  if (element.tagName !== "pre") {
    parsedCodeBlockCache.set(element, null);
    return null;
  }

  const codeElement = element.children.find((child) =>
    isElementNode(child, "code"),
  );
  if (!codeElement) {
    parsedCodeBlockCache.set(element, null);
    return null;
  }

  const classNames = getClassNames(codeElement);
  const languageClass = classNames.find((item) => item.startsWith("language-"));
  const language = languageClass?.replace("language-", "") ?? "";
  const meta =
    getStringProp(codeElement, "meta") ??
    getStringProp(codeElement, "dataMeta");

  const parsed: ParsedCodeBlock = {
    code: hastToString(codeElement),
    language,
    meta,
    classes: classNames,
    streamStatus:
      getStringProp(codeElement, "data-stream-status") === "loading"
        ? ("loading" as const)
        : ("done" as const),
  };
  parsedCodeBlockCache.set(element, parsed);
  return parsed;
};

const isDisplayMathCodeBlock = (parsed: ParsedCodeBlock) =>
  parsed.language === "math" || parsed.classes.includes("math-display");

const getDisplayMath = (element: Element) => {
  const parsed = parseCodeBlock(element);
  return parsed && isDisplayMathCodeBlock(parsed) ? parsed.code : null;
};

const isMermaidCodeBlock = (parsed: ParsedCodeBlock) =>
  parsed.language.toLowerCase() === "mermaid";

const shouldRenderWithMermaidSlot = (
  parsed: ParsedCodeBlock,
  env: RenderEnvironment,
) => isMermaidCodeBlock(parsed) && Boolean(env.slots.Mermaid);

const renderMermaidDiagram = (
  element: Element,
  parsed: ParsedCodeBlock,
  env: RenderEnvironment,
  parents: Element[],
) =>
  renderSlot(env, "Mermaid", {
    code: parsed.code,
    meta: parsed.meta,
    streamStatus: parsed.streamStatus,
    options: env.mermaidOptions,
    onCopyCode: env.eventCallbacks?.onCopyCodeBlock,
    onRenderTypeChange: env.eventCallbacks?.onMermaidRenderTypeChange,
    onDownload: env.eventCallbacks?.onMermaidDownload,
    onRenderError: env.eventCallbacks?.onMermaidRenderError,
    parents,
    raw: element,
  });

const renderCodeGroup = (
  elements: Element[],
  env: RenderEnvironment,
  parents: Element[],
) => {
  const codeBlocks = elements
    .map((element) => parseCodeBlock(element))
    .filter((value): value is NonNullable<typeof value> => Boolean(value))
    .map(({ code, language }) => ({ code, language }));

  const configBase: CodeBarBaseConfig = env.codeBarConfig
    ? typeof env.codeBarConfig === "function"
      ? env.codeBarConfig({ codeBlocks })
      : env.codeBarConfig
    : { finished: true, showCodeBar: false };

  const blocks = elements.map((element, index) => {
    const parsed = parseCodeBlock(element);
    if (!parsed) {
      return null;
    }

    const hideLanguage = Array.isArray(configBase.autoHideCodeHeaderLanguage)
      ? configBase.autoHideCodeHeaderLanguage
      : configBase.autoHideCodeHeaderLanguage
        ? [configBase.autoHideCodeHeaderLanguage]
        : HIDE_HEADER_LANGUAGES;

    return (
      <React.Fragment key={`${parsed.language}-${index}`}>
        {renderSlot(env, "CodeBlock", {
          language: parsed.language,
          code: parsed.code,
          meta: parsed.meta,
          showHeader: !hideLanguage.includes(parsed.language.toLowerCase()),
          loading: !configBase.finished,
          showLineNumbers: env.showCodeLineNumbers,
          defaultExpanded: env.defaultCodeBlockExpanded,
          onCopyCode: env.eventCallbacks?.onCopyCodeBlock,
          onPreview: (text: string) =>
            env.eventCallbacks?.onCodeBlockPreview?.(text, parsed.language),
          onShow: env.eventCallbacks?.onCodeBlockShowEvent,
          parents,
        })}
      </React.Fragment>
    );
  });

  if (!configBase.showCodeBar) {
    return <>{blocks}</>;
  }

  return renderSlot(env, "CodeBar", {
    loading: !configBase.finished,
    defaultExpand: configBase.defaultExpand,
    showBar: configBase.showCodeBar,
    expandedFinishedText: configBase.expandedFinishedText,
    unExpandFinishedText: configBase.unExpandFinishedText,
    codeBarLoadingText: configBase.codeBarLoadingText,
    codeBlocks,
    onCodeBarExpandChange: (expanded: boolean) =>
      env.eventCallbacks?.onCodeBarExpandChange?.(
        expanded,
        codeBlocks[0]?.language,
        0,
      ),
    onCodeBarMounted: () => env.eventCallbacks?.onCodeBarMounted?.(0),
    children: () => blocks,
    parents,
  });
};

const renderChildren = (
  nodes: ElementContent[],
  env: RenderEnvironment,
  parents: Element[],
) => {
  const rendered: React.ReactNode[] = [];

  for (let index = 0; index < nodes.length; index += 1) {
    const current = nodes[index];

    if (isElementNode(current, "pre")) {
      const parsed = parseCodeBlock(current);

      if (parsed && shouldRenderWithMermaidSlot(parsed, env)) {
        rendered.push(
          <React.Fragment key={`mermaid-${index}`}>
            {renderMermaidDiagram(current, parsed, env, parents)}
          </React.Fragment>,
        );
        continue;
      }

      if (parsed && !isDisplayMathCodeBlock(parsed)) {
        const group = [current];

        while (env.adjacentCodeAsGroup && index + 1 < nodes.length) {
          const next = nodes[index + 1];
          if (!isElementNode(next, "pre")) {
            break;
          }

          const nextParsed = parseCodeBlock(next);
          if (
            !nextParsed ||
            isDisplayMathCodeBlock(nextParsed) ||
            shouldRenderWithMermaidSlot(nextParsed, env)
          ) {
            break;
          }

          group.push(next);
          index += 1;
        }

        rendered.push(
          <React.Fragment key={`code-group-${index}`}>
            {renderCodeGroup(group, env, parents)}
          </React.Fragment>,
        );
        continue;
      }
    }

    rendered.push(
      <React.Fragment key={`node-${index}`}>
        {renderNode(current, env, parents)}
      </React.Fragment>,
    );
  }

  return rendered;
};

const renderNode = (
  node: ElementContent,
  env: RenderEnvironment,
  parents: Element[],
): React.ReactNode => {
  if (node.type === "text") {
    return node.value;
  }

  if (node.type !== "element") {
    return null;
  }

  const nextParents = [node, ...parents];
  const children = renderChildren(node.children, env, nextParents);
  const renderRest = (child: ElementContent) =>
    renderNode(child, env, nextParents);

  const hasHtmlCallbacks = Boolean(env.renderHtml || env.renderRawHtml);
  const currentHTML = hasHtmlCallbacks ? serializeHastNode(node) : "";
  const childrenHTML = hasHtmlCallbacks ? serializeHastNode(node.children) : "";

  const inserted = readInsertedElement(node);
  if (inserted && env.insertedElements?.[inserted.index]) {
    return env.insertedElements[inserted.index].render(inserted.text);
  }

  if (node.tagName === TAIL_MARKER_TAG) {
    const kind = getStringProp(node, "dataKind");

    if (kind === "ellipsis") {
      return "...";
    }

    if (kind === "indicator") {
      return renderSlot(env, "Indicator", {
        parents,
        raw: node,
      });
    }
  }

  if (node.tagName === "data-inline" || node.tagName === "data-block") {
    const value = getStringProp(node, "value");
    let parsedValue: unknown;
    try {
      parsedValue = value ? JSON.parse(value) : undefined;
    } catch {
      parsedValue = undefined;
    }
    const rendered = env.renderDataSlot?.({
      display: node.tagName === "data-inline" ? "inline" : "block",
      type: getStringProp(node, "type") ?? "",
      value: parsedValue,
      alt: getStringProp(node, "alt"),
      children,
    });

    return rendered ?? getStringProp(node, "alt") ?? children;
  }

  if (node.tagName === "br") {
    return renderSlot(env, "BreakLine", {
      parents,
      raw: node,
    });
  }

  if (node.tagName === "pre") {
    const displayMath = getDisplayMath(node);
    if (displayMath) {
      return renderSlot(env, "Tex", {
        tex: displayMath,
        mode: "display",
        parents,
        raw: node,
      });
    }
  }

  if (
    node.tagName === "code" &&
    (hasClassName(node, "math-inline") || hasClassName(node, "language-math"))
  ) {
    return renderSlot(env, "Tex", {
      tex: hastToString(node),
      mode: "inline",
      parents,
      raw: node,
    });
  }

  if (node.tagName === "a") {
    const href = getStringProp(node, "href");
    const rule = href ? inferLinkRule(env.linkPolicy, href) : true;
    const canCallback =
      typeof rule === "boolean" ? false : rule.callback === true;

    return renderSlot(env, "Link", {
      href: isSafeUrl(href, env.allowedLinkProtocols) ? href : undefined,
      originalHref: canCallback ? href : undefined,
      title: getStringProp(node, "title"),
      type: "markdown",
      linkPolicy: rule,
      allowedLinkProtocols: env.allowedLinkProtocols,
      onLinkClick: canCallback ? env.eventCallbacks?.onLinkClick : undefined,
      onSendMessage: env.eventCallbacks?.onSendMessage,
      onLinkRender: env.eventCallbacks?.onLinkRender,
      children,
      parents,
      raw: node,
    });
  }

  if (node.tagName === "img") {
    return renderSlot(env, "Image", {
      src: getStringProp(node, "src") ?? null,
      imageOptions: {
        ...env.imageOptions,
        alt: getStringProp(node, "alt") ?? env.imageOptions?.alt,
      },
      onImageClick: env.eventCallbacks?.onImageClick,
      onImageRender: env.eventCallbacks?.onImageRender,
      parents,
      raw: node,
    });
  }

  if (node.tagName === "p") {
    return renderSlot(env, "Paragraph", {
      forceBrInterSpacing: env.forceBrInterSpacing,
      children,
      parents,
      raw: node,
    });
  }

  if (/^h[1-6]$/.test(node.tagName)) {
    return renderSlot(env, "Header", {
      node,
      children,
      parents,
      raw: node,
    });
  }

  if (node.tagName === "em") {
    return renderSlot(env, "Emphasis", {
      node,
      children,
      parents,
      raw: node,
    });
  }

  if (node.tagName === "strong") {
    return renderSlot(env, "Strong", {
      node,
      children,
      parents,
      raw: node,
    });
  }

  if (node.tagName === "blockquote") {
    return renderSlot(env, "Blockquote", {
      node,
      children,
      parents,
      raw: node,
    });
  }

  if (node.tagName === "ul" || node.tagName === "ol") {
    return renderSlot(env, "List", {
      node,
      children,
      parents,
      raw: node,
    });
  }

  if (node.tagName === "table") {
    return renderSlot(env, "Table", {
      children: <table>{children}</table>,
      parents,
      raw: node,
    });
  }

  const maybeRaw = env.renderRawHtml?.({
    tagName: node.tagName,
    props: getReactProps(node),
    parents,
    renderRest,
    node,
    currentHTML,
    childrenHTML,
  });

  if (maybeRaw !== undefined && maybeRaw !== null) {
    return maybeRaw;
  }

  const maybeCustom = env.renderHtml?.({
    tagName: node.tagName,
    props: getReactProps(node),
    children,
    node,
    childrenHTML,
    currentHTML,
  });

  if (maybeCustom !== undefined && maybeCustom !== null) {
    return maybeCustom;
  }

  const props = getReactProps(node);

  if (VOID_HTML_ELEMENTS.has(node.tagName)) {
    return React.createElement(node.tagName, props);
  }

  return React.createElement(node.tagName, props, children);
};

export const resolveSlots = (
  overrides?: MDRendererSlots,
): MDRendererSlotsWithRequired => ({
  ...defaultSlots,
  ...(overrides ?? {}),
});

export const renderRichTree = (
  root: Root | undefined,
  env: RenderEnvironment,
) => {
  if (!root) {
    return null;
  }

  return renderChildren(root.children as ElementContent[], env, []);
};
