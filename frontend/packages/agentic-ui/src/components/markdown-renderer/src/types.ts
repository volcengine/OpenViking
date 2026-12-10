/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type React from "react";
import type { Element, ElementContent, Root } from "hast";
import type { Root as MdastRoot } from "mdast";
import type { MermaidConfig } from "mermaid";

import type {
  AstPluginsInput,
  IAstPlugin,
  ISourcePlugin,
  SourcePluginsInput,
} from "./plugins";

import type { SmoothOptions } from "./engine/smooth";

export type SlotCommonProps<T = object> = T &
  Omit<
    {
      className?: string;
      style?: React.CSSProperties;
      children?: React.ReactNode;
      renderRest?: (node: ElementContent) => React.ReactNode;
      raw?: ElementContent;
      parents?: Element[];
    },
    keyof T
  >;

export type MDRendererBreakLineProps = SlotCommonProps;

export type MDRendererTexProps = SlotCommonProps<{
  tex: string;
  mode?: "display" | "inline";
}>;

export type MDRendererMermaidRenderType = "diagram" | "source";
export type MDRendererMermaidStreamStatus = "loading" | "done";

export type MDRendererMermaidThemeConfig = Pick<
  MermaidConfig,
  "theme" | "themeVariables" | "fontFamily" | "look" | "handDrawnSeed"
>;

export interface MDRendererMermaidFeatures {
  /** Allows switching between the rendered diagram and its source. */
  source?: boolean;
  /** Enables wheel/button zooming, pointer panning, and viewport reset. */
  zoom?: boolean;
  /** Enables PNG export for a rendered diagram. */
  download?: boolean;
  /** Enables copying the Mermaid source while source view is active. */
  copy?: boolean;
}

export enum MDRendererMermaidActionKey {
  ZoomIn = "zoom_in",
  ZoomOut = "zoom_out",
  ZoomReset = "zoom_reset",
  Download = "download",
  Copy = "copy",
}

export interface MDRendererMermaidAction {
  key: MDRendererMermaidActionKey | string;
  target: React.ComponentType | React.ReactNode;
}

export interface MDRendererMermaidOptions {
  /** Safe visual Mermaid configuration. Security-related fields are always pinned internally. */
  config?: MDRendererMermaidThemeConfig;
  /** Initial view shown by the built-in Mermaid slot. */
  defaultRenderType?: MDRendererMermaidRenderType;
  /** Leading/trailing render throttle used while a fence is still streaming. */
  throttleMs?: number;
  /** Enables or disables built-in Mermaid interactions. */
  features?: MDRendererMermaidFeatures;
  /**
   * Adds actions after the built-ins, or replaces/reorders the complete action
   * list when a function is supplied.
   */
  actions?:
    | MDRendererMermaidAction[]
    | ((
        defaultActions: MDRendererMermaidAction[],
      ) => MDRendererMermaidAction[]);
}

export type OnMermaidRenderTypeChangeCallback = (
  renderType: MDRendererMermaidRenderType,
  code: string,
) => void;

export type OnMermaidDownloadCallback = (code: string, format: "png") => void;

export type OnMermaidRenderErrorCallback = (
  error: unknown,
  code: string,
) => void;

export type MDRendererMermaidProps = SlotCommonProps<{
  /** Mermaid diagram definition from a fenced `mermaid` code block. */
  code: string;
  /** Optional fenced-code metadata. */
  meta?: string;
  /** Whether the source fence is still receiving streamed content. */
  streamStatus: MDRendererMermaidStreamStatus;
  /** Built-in Mermaid rendering and interaction options. */
  options?: MDRendererMermaidOptions;
  onCopyCode?: OnCopyCodeBlockCallback;
  onRenderTypeChange?: OnMermaidRenderTypeChangeCallback;
  onDownload?: OnMermaidDownloadCallback;
  onRenderError?: OnMermaidRenderErrorCallback;
}>;

export type MDRendererCodeBlockHighlighterProps = SlotCommonProps<{
  language?: string;
  code: string;
  /** Code-block mode, including its local override. Inherits the page when omitted. */
  dark?: boolean;
  /**
   * Renders a left-side line number gutter alongside the highlighted code.
   * Off by default. The gutter is one column per `\n`-separated line.
   */
  showLineNumbers?: boolean;
}>;

export type MDRendererCodeBlockProps = SlotCommonProps<{
  language?: string;
  code: string;
  showHeader?: boolean;
  meta?: string;
  indent?: number;
  loading?: boolean;
  /** Initial code-block mode. When omitted, follows the page until the user toggles it. */
  dark?: boolean;
  /** Show the independent code-block theme switch. @default true */
  showDarkSwitch?: boolean;
  /**
   * Renders a left-side line number gutter inside the code block.
   * Off by default. Forwarded to the highlighter slot.
   */
  showLineNumbers?: boolean;
  /**
   * Initial expanded state of the code body. The header chevron always
   * remains visible so the user can re-expand a collapsed block.
   * @default true
   */
  defaultExpanded?: boolean;
  /** Fired whenever the user toggles the in-header expand/collapse chevron. */
  onExpandChange?: (expanded: boolean) => void;
  /** Fired when the user requests a code-block theme change. */
  onDarkChange?: (value: boolean) => void;
  /**
   * Notification fired AFTER the component has written the code to the
   * clipboard. The component owns the clipboard write — implement this only
   * for analytics, toasts, or to override the copied payload.
   */
  onCopyCode?: OnCopyCodeBlockCallback;
  onPreview?: (text: string) => void;
  onShow?: (codeType?: string) => void;
}>;

/**
 * Stable identifiers for the built-in header action buttons.
 * Use these keys when filtering/extending the header `actions` prop.
 */
export enum MDRendererCodeBlockHeaderInnerActionKey {
  DarkSwitch = "dark_switch",
  Copy = "copy",
  Expand = "expand",
}

export interface MDRendererCodeBlockHeaderAction {
  key: MDRendererCodeBlockHeaderInnerActionKey | string;
  target: React.ComponentType | React.ReactNode;
}

export type MDRendererCodeBlockHeaderProps = SlotCommonProps<{
  language?: string;
  code: string;
  meta?: string;
  loading?: boolean;
  /** Controlled theme state supplied by CodeBlock. */
  dark?: boolean;
  /** Initial theme state when the header is used without a controlled dark prop. */
  defaultDark?: boolean;
  /** Current expanded state. Drives the chevron rotation and aria-expanded. */
  expanded?: boolean;
  /**
   * Whether the copy action is currently in its post-click "Copied" state.
   * Drives the copy-icon swap (Copy → Check) and the success color.
   */
  copied?: boolean;
  left?: React.ReactNode;
  /**
   * Customize the action button list. Pass an array to ADD entries after
   * the built-in Copy / DarkSwitch / Expand buttons, or a function that
   * receives the default array and returns the final list (allowing
   * filtering, reordering, or replacement).
   */
  actions?:
    | MDRendererCodeBlockHeaderAction[]
    | ((
        prev: MDRendererCodeBlockHeaderAction[],
      ) => MDRendererCodeBlockHeaderAction[]);
  /**
   * Notification fired after the parent CodeBlock has written to the
   * clipboard. Prefer wiring through `MDRendererCodeBlockProps.onCopyCode` or
   * `MDRendererProps.eventCallbacks.onCopyCodeBlock` instead of overriding here.
   */
  onCopyCode?: OnCopyCodeBlockCallback;
  /** Fired when the user clicks the in-header copy button. */
  onCopyClick?: () => void;
  /** Fired when the user clicks the in-header expand/collapse chevron. */
  onExpandToggle?: () => void;
  /** Fired when the user clicks the theme switch; not on mount or prop updates. */
  onDarkChange?: (value: boolean) => void;
}>;

export interface MDRendererCodeBlockGroupItem {
  language: string;
  code: string;
}

export type MDRendererCodeBarProps = SlotCommonProps<{
  loading: boolean;
  defaultExpand?: boolean;
  showBar?: boolean;
  expandedFinishedText?: string;
  unExpandFinishedText?: string;
  codeBarLoadingText?: string;
  codeBlocks: MDRendererCodeBlockGroupItem[];
  onCodeBarExpandChange?: (expand: boolean) => void;
  onCodeBarMounted?: () => void;
  children?: (expand: boolean) => React.ReactNode;
}>;

export type MDRendererTableProps = SlotCommonProps<
  React.HTMLAttributes<HTMLDivElement>
>;

export type MDRendererParagraphProps = SlotCommonProps<
  React.HTMLAttributes<HTMLDivElement> & {
    forceBrInterSpacing?: boolean;
  }
>;

export type MDRendererLinkProps = SlotCommonProps<{
  href?: string;
  /** Parser-provided Markdown destination for opted-in callbacks; never assign directly to a DOM href. */
  originalHref?: string;
  title?: string;
  type?: "markdown" | "autolink";
  linkPolicy?: MDRendererLinkCustomLinkAllowed;
  /** 除默认的 http/https/mailto/tel 外，额外视为安全的协议。 */
  allowedLinkProtocols?: readonly string[];
  onLinkClick?: OnLinkClickCallback;
  onSendMessage?: OnSendMessageCallback;
  onLinkRender?: OnLinkRenderCallback;
  onOpenLink?: OnOpenLinkCallback;
}>;

export type MDRendererIndicatorProps = SlotCommonProps;

export type MDRendererEmphasisProps = SlotCommonProps<{ node: Element }>;

export type MDRendererStrongProps = SlotCommonProps<{ node: Element }>;

export type MDRendererHeaderProps = SlotCommonProps<{ node: Element }>;

export type MDRendererBlockquoteProps = SlotCommonProps<{ node: Element }>;

export type MDRendererListProps = SlotCommonProps<{ node: Element }>;

export interface ResponsiveNaturalSizeOptions {
  minWidth?: number;
  minHeight?: number;
  maxWidth?: number;
  maxHeight?: number;
}

export interface ImageOptions {
  alt?: string;
  width?: number;
  height?: number;
  objectFit?: React.CSSProperties["objectFit"];
  objectPosition?: React.CSSProperties["objectPosition"];
  squareContainer?: boolean;
  forceHttps?: boolean;
  responsiveNaturalSize?: boolean | ResponsiveNaturalSizeOptions;
  showTitle?: boolean;
  centered?: boolean;
  preview?: boolean;
  processSrcBeforeLoad?: (src: string) => Promise<string | undefined | null>;
}

export enum ImageStatus {
  Loading = "loading",
  Success = "success",
  Failed = "failed",
}

export interface ImageEventData {
  src: string | null;
  alt?: string;
  status: ImageStatus;
}

export type OnImageClickCallback = (
  event: React.MouseEvent,
  eventData: ImageEventData,
) => void;

export type OnImageRenderCallback = (event: ImageEventData) => void;

export type OnImageContextMenu = (event: React.MouseEvent) => void;

export type OnImageMouseEnter = (event: React.MouseEvent) => void;

export type MDRendererImageProps = SlotCommonProps<{
  src?: string | null;
  wrapperClassName?: string;
  wrapperStyle?: React.CSSProperties;
  onImageClick?: OnImageClickCallback;
  onImageRender?: OnImageRenderCallback;
  onImageContextMenu?: OnImageContextMenu;
  onImageMouseEnter?: OnImageMouseEnter;
  imageOptions?: ImageOptions;
  errorClassName?: string;
  onImageLoadComplete?: () => void;
  usePlaceholder?: boolean;
  placeholder?: React.ReactNode;
  dark?: boolean;
}>;

export interface MDRendererSlotsWrapperProps {
  type: MDRendererCommonSlotsType;
  props?: unknown;
  children?: React.ReactNode;
}

export interface MDRendererSlotsErrorFallbackProps {
  type: MDRendererCommonSlotsType;
  props?: unknown;
  error?: unknown;
  onReset?: () => void;
}

export interface MDRendererSlots {
  SlotsWrapper?: React.ComponentType<MDRendererSlotsWrapperProps> | null;
  SlotsErrorFallback?: React.ComponentType<MDRendererSlotsErrorFallbackProps> | null;
  BreakLine?: React.ComponentType<MDRendererBreakLineProps> | null;
  Tex?: React.ComponentType<MDRendererTexProps> | null;
  Mermaid?: React.ComponentType<MDRendererMermaidProps> | null;
  CodeBlockHighlighter?: React.ComponentType<MDRendererCodeBlockHighlighterProps> | null;
  CodeBlock?: React.ComponentType<MDRendererCodeBlockProps> | null;
  CodeBlockHeader?: React.ComponentType<MDRendererCodeBlockHeaderProps> | null;
  CodeBar?: React.ComponentType<MDRendererCodeBarProps> | null;
  Table?: React.ComponentType<MDRendererTableProps> | null;
  Image?: React.ComponentType<MDRendererImageProps> | null;
  Indicator?: React.ComponentType<MDRendererIndicatorProps> | null;
  Paragraph?: React.ComponentType<MDRendererParagraphProps> | null;
  Link?: React.ComponentType<MDRendererLinkProps> | null;
  Emphasis?: React.ComponentType<MDRendererEmphasisProps> | null;
  Strong?: React.ComponentType<MDRendererStrongProps> | null;
  Header?: React.ComponentType<MDRendererHeaderProps> | null;
  List?: React.ComponentType<MDRendererListProps> | null;
  Blockquote?: React.ComponentType<MDRendererBlockquoteProps> | null;
}

export type MDRendererCommonSlotsType = Exclude<
  keyof MDRendererSlots,
  "SlotsWrapper" | "SlotsErrorFallback"
>;

export type MDRendererSlotsWithRequired = Required<MDRendererSlots>;

export type OnCopyCodeBlockCallback = (content: string, lang?: string) => void;

export type OnCodeBlockPreviewCallback = (
  content: string,
  language: string,
) => void;

export type OnCodeBarExpandChangeCallback = (
  currentState: boolean,
  codeType?: string,
  index?: number,
) => void;

export enum LinkType {
  wiki = "wiki",
  normal = "normal",
  coco = "coco",
}

export interface LinkEventData {
  url: string;
  parsedUrl: URL | null;
  exts: {
    type: LinkType;
    wiki_link?: string;
  };
  openLink: (url?: string) => void;
}

export type OnLinkClickCallback = (
  event: React.MouseEvent,
  eventData: LinkEventData,
) => void;

export type OnSendMessageCallback = (message: string) => void;

export type OnLinkRenderCallback = (
  event: Omit<LinkEventData, "exts" | "openLink">,
) => void;

export type OnOpenLinkCallback = (url?: string) => void;

export interface MDRendererLinkCustomLinkAllowedConfig {
  render?: boolean;
  callback?: boolean;
  /** 默认保留浏览器导航；callback 模式移除 href，并由回调完全接管。 */
  navigation?: "native" | "callback";
}

export type MDRendererLinkCustomLinkAllowed =
  | boolean
  | MDRendererLinkCustomLinkAllowedConfig
  | ((link: string) => boolean | MDRendererLinkCustomLinkAllowedConfig);

export interface ElementEventCallbacks {
  onLinkClick?: OnLinkClickCallback;
  onImageClick?: OnImageClickCallback;
  onSendMessage?: OnSendMessageCallback;
  onLinkRender?: OnLinkRenderCallback;
  onImageRender?: OnImageRenderCallback;
  onCopyCodeBlock?: OnCopyCodeBlockCallback;
  onCodeBarExpandChange?: OnCodeBarExpandChangeCallback;
  onCodeBlockPreview?: OnCodeBlockPreviewCallback;
  onCodeBlockShowEvent?: (codeType?: string) => void;
  onCodeBarMounted?: (index?: number) => void;
  onMermaidRenderTypeChange?: OnMermaidRenderTypeChangeCallback;
  onMermaidDownload?: OnMermaidDownloadCallback;
  onMermaidRenderError?: OnMermaidRenderErrorCallback;
}

export interface MDRendererTranslate {
  /** Tooltip on the in-header copy button while idle. Default: "Copy". */
  copyTitle?: string;
  /** Tooltip on the in-header copy button after a successful copy. Default: "Copied". */
  copiedTitle?: string;
  /** Tooltip on the in-header expand chevron when the body is collapsed. Default: "Expand". */
  expandTitle?: string;
  /** Tooltip on the in-header expand chevron when the body is expanded. Default: "Collapse". */
  collapseTitle?: string;
  /** Status shown while Mermaid is rendering. */
  mermaidLoadingText?: string;
  /** Status shown while a streaming Mermaid diagram is refreshing. */
  mermaidUpdatingText?: string;
  /** Message shown when a Mermaid definition cannot be rendered. */
  mermaidErrorText?: string;
  /** Mermaid diagram-view switch label. */
  mermaidDiagramTitle?: string;
  /** Mermaid source-view switch label. */
  mermaidSourceTitle?: string;
  /** Mermaid zoom-in action label. */
  mermaidZoomInTitle?: string;
  /** Mermaid zoom-out action label. */
  mermaidZoomOutTitle?: string;
  /** Mermaid viewport reset action label. */
  mermaidZoomResetTitle?: string;
  /** Mermaid PNG download action label. */
  mermaidDownloadTitle?: string;
  /** Mermaid-specific source copy label. */
  mermaidCopyTitle?: string;
  /** Mermaid-specific copied label. */
  mermaidCopiedTitle?: string;
  /** Mermaid PNG download failure message. */
  mermaidDownloadErrorText?: string;
  codeBarLoadingText?: string;
  codeBarExpandedFinishedText?: string;
  codeBarUnExpandFinishedText?: string;
}

export const DEFAULT_TRANSLATE: Required<MDRendererTranslate> = {
  copyTitle: "Copy",
  copiedTitle: "Copied",
  expandTitle: "Expand",
  collapseTitle: "Collapse",
  mermaidLoadingText: "Rendering diagram…",
  mermaidUpdatingText: "Updating diagram…",
  mermaidErrorText: "Unable to render diagram",
  mermaidDiagramTitle: "Diagram",
  mermaidSourceTitle: "Source",
  mermaidZoomInTitle: "Zoom in",
  mermaidZoomOutTitle: "Zoom out",
  mermaidZoomResetTitle: "Reset zoom",
  mermaidDownloadTitle: "Download PNG",
  mermaidCopyTitle: "Copy source",
  mermaidCopiedTitle: "Copied",
  mermaidDownloadErrorText: "Unable to download diagram",
  codeBarLoadingText: "Running",
  codeBarExpandedFinishedText: "Hide Detail",
  codeBarUnExpandFinishedText: "Show Detail",
};

export interface AutoFixSyntaxConfig {
  autoFixEnding?: boolean;
  imageEmphasisTitle?: boolean;
  /**
   * Opt-in. Reconstructs a trailing `** <content>` (a strong opener followed by
   * a space) into a real `<strong>` node at the AST layer. CommonMark's
   * left-flanking rule forbids `**` followed by whitespace from opening
   * emphasis, so this cannot be recovered at the string layer. Off by default;
   * enabling it matches @flow-web/md-box behavior. Empty content such as a lone
   * `** *` is left untouched (it parses to a thematic break).
   */
  aggressiveEmphasis?: boolean;
}

/** Grouped markdown parsing configuration. Replaces the individual parsing props on MDRendererProps. */
export interface MDRendererParsingOptions {
  /** Keeps single newlines as rendered line breaks. Defaults to `true`. */
  breaks?: boolean;
  /** Adds spacing between CJK and Latin/number text where appropriate. Defaults to `true`. */
  autoSpacing?: boolean;
  /** Enables automatic URL autolinking behavior. Defaults to `true`. */
  autolink?: boolean;
  /** Enables GFM footnotes. Defaults to `true`. */
  footnote?: boolean;
  /** Enables `$...$` and `$$...$$` math parsing. Defaults to `true`. */
  dollarMath?: boolean;
  /** Enables Pandoc-style `\\(...\\)` and `\\[...\\]` math compatibility. Defaults to `true`. */
  latexMath?: boolean;
  /** Enables classic 4-space indented code blocks. Defaults to `false`. */
  indentedCode?: boolean;
  /** Enables syntax auto-fix or provides detailed auto-fix config. Defaults to `true`. */
  autoFixSyntax?: boolean | AutoFixSyntaxConfig;
  /** Enables punctuation typography improvements. Defaults to `false`. */
  smartypants?: boolean;
  /** Allows additional raw HTML tags, or enables all supported tags. Defaults to `false`. */
  enabledHtmlTags?: string[] | boolean;
}

export interface OnHopParams {
  renderedText: string;
  prevRenderedText: string;
  ast?: MdastRoot;
  prevAst?: MdastRoot;
  prevEndNodeType?: StandardNodeTypeEnum;
  endNodeType?: StandardNodeTypeEnum;
}

export type OnHopCallback = (params: OnHopParams) => void;
export type OnFinishedCallback = () => void;

export interface RenderHtmlParams {
  tagName: string;
  props: Record<string, unknown> & { style?: React.CSSProperties };
  children: React.ReactNode;
  node: Element;
  childrenHTML: string;
  currentHTML: string;
}

export type RenderHtmlType = (
  params: RenderHtmlParams,
) => React.ReactNode | null | undefined;

export interface RenderRawHtmlParams {
  tagName: string;
  props: Record<string, unknown> & { style?: React.CSSProperties };
  parents: Element[];
  renderRest: (node: ElementContent) => React.ReactNode;
  node: Element;
  childrenHTML: string;
  currentHTML: string;
}

export type RenderRawHtmlType = (
  params: RenderRawHtmlParams,
) => React.ReactNode | null | undefined;

export interface RenderDataSlotParamsType {
  display: "inline" | "block";
  type: string;
  value: unknown;
  alt?: string;
  children: React.ReactNode;
}

export type RenderDataSlotType = (
  params: RenderDataSlotParamsType,
) => React.ReactNode;

export type InsertedElementItemType = "inline" | "newline" | "block";

export interface InsertedElementItem {
  range: number | [number, number];
  render: (text?: string) => React.ReactNode | string | undefined;
  type?: InsertedElementItemType;
  mode?: "element" | "raw";
}

export type TextSlotPlacement = "replace" | "before" | "after";

export interface TextSlotRenderContext {
  /** The currently visible text for the injected range. */
  text: string;
  /** The original text selected by the slot before placement is applied. */
  targetText: string;
  /** Start offset of the original target range in the source markdown. */
  start: number;
  /** End offset of the original target range in the source markdown. */
  end: number;
  /** Whether the rendered content replaces the range or is inserted before/after it. */
  placement: TextSlotPlacement;
  /** Zero-based index of the slot within the normalized slot list. */
  index: number;
  /** The original markdown source passed to the renderer. */
  source: string;
}

export type TextSlotRenderValue =
  | React.ReactNode
  | string
  | undefined
  | ((context: TextSlotRenderContext) => React.ReactNode | string | undefined);

export interface TextSlotRange {
  /** Target range in the original markdown source. */
  range: number | [number, number];
  /** Renders the slot content for this range. */
  render: TextSlotRenderValue;
  /** Controls whether the slot behaves inline, as a newline, or as a block. */
  display?: InsertedElementItemType;
  /** Controls whether the slot replaces the range or renders before/after it. */
  placement?: TextSlotPlacement;
  /** Uses React element rendering by default, or raw HTML string mode when set to `raw`. */
  mode?: "element" | "raw";
}

export interface TextSlotPoint {
  /** Single insertion offset in the original markdown source. */
  at: number;
  /** Renders the slot content for this insertion point. */
  render: TextSlotRenderValue;
  /** Controls whether the slot behaves inline, as a newline, or as a block. */
  display?: InsertedElementItemType;
  /** Indicates whether the insertion is conceptually before or after the point. */
  placement?: Exclude<TextSlotPlacement, "replace">;
  /** Uses React element rendering by default, or raw HTML string mode when set to `raw`. */
  mode?: "element" | "raw";
}

export type TextSlot = TextSlotRange | TextSlotPoint;

export interface TextSlotMatchContext extends TextSlotRenderContext {
  /** The regex match object captured for this slot. */
  match: RegExpExecArray;
  /** Convenience alias for `match[0]`. */
  matchText: string;
}

export interface CreateTextSlotsFromMatchesOptions {
  /** Renders the slot content for each regex match. */
  render:
    | React.ReactNode
    | string
    | undefined
    | ((context: TextSlotMatchContext) => React.ReactNode | string | undefined);
  /** Controls whether each generated slot behaves inline, as a newline, or as a block. */
  display?: InsertedElementItemType;
  /** Controls whether matches are replaced or kept and decorated before/after. */
  placement?: TextSlotPlacement;
  /** Uses React element rendering by default, or raw HTML string mode when set to `raw`. */
  mode?: "element" | "raw";
}

export interface CodeBarBaseConfig {
  finished: boolean;
  compact?: boolean;
  /** Hides the code-bar button/container and renders code content directly when set to `false`. */
  showCodeBar?: boolean;
  defaultExpand?: boolean;
  expandedFinishedText?: string;
  unExpandFinishedText?: string;
  codeBarLoadingText?: string;
  autoHideCodeHeaderLanguage?: string | string[];
}

export interface CodeBarConfigGetterParams {
  codeBlocks: MDRendererCodeBlockGroupItem[];
}

export type CodeBarConfig =
  | CodeBarBaseConfig
  | ((params: CodeBarConfigGetterParams) => CodeBarBaseConfig);

export interface TableSpilloverConfig {
  /** Enables wide-table spillover. Defaults to `true` when a config object is provided. */
  enabled?: boolean;
  /** Temporarily disables spillover even when it is enabled on an ancestor. */
  forceDisabled?: boolean;
  /** Absolute inline size of the wider outer container, such as `1000px`. */
  outerInlineSize?: string;
  /** Absolute inline size of the readable inner container, such as `560px`. */
  innerInlineSize?: string;
  /** Left/start padding outside the readable inner container. Defaults to `0px`. */
  outsidePaddingInlineStart?: string;
  /** Right/end padding outside the readable inner container. Defaults to `0px`. */
  outsidePaddingInlineEnd?: string;
  /** Right/end padding inside the table scroll area. Defaults to `16px`. */
  insidePaddingInlineEnd?: string;
}

export type TableSpillover = boolean | TableSpilloverConfig;

type TableSpilloverCssVariable =
  | "--md-box-table-spillover-outer-inline-size"
  | "--md-box-table-spillover-inner-inline-size"
  | "--md-box-table-spillover-outside-padding-inline-start"
  | "--md-box-table-spillover-outside-padding-inline-end"
  | "--md-box-table-spillover-inside-padding-inline-end";

export type MDRendererStyle = React.CSSProperties &
  Partial<Record<TableSpilloverCssVariable, string | number>>;

export enum StandardNodeTypeEnum {
  Thematic = "thematic",
  Heading = "heading",
  CodeBlock = "code_block",
  Html = "html",
  LinkDefRef = "link_def_ref",
  Paragraph = "paragraph",
  Table = "table",
  BlockQuote = "block_quote",
  List = "list",
  ListItem = "list_item",
  InlineCode = "inline_code",
  Emphasis = "emphasis",
  Strong = "strong",
  Link = "link",
  Image = "image",
  StrikeThrough = "strike_through",
  Text = "text",
  MathBlock = "math_block",
  InlineMath = "inline_math",
  Empty = "empty",
  Unknown = "unknown",
}

export interface MDRendererController {
  /** Returns the rendered root element. */
  getRootElement: () => HTMLElement | null;
  /** Flushes any pending smooth-stream cursor to the end immediately. */
  flushSmoothCursor: () => void;
}

export interface MDRendererProps
  extends Omit<React.HTMLAttributes<HTMLDivElement>, "translate"> {
  /** Extra class names applied to the root element. */
  className?: string;
  /** Inline styles applied to the root element. */
  style?: MDRendererStyle;
  /** MDRenderer-compatible protocol flag that enables wide-table spillover. */
  "data-table-spillover"?: "true" | "false" | boolean;
  /** MDRenderer-compatible protocol flag that temporarily disables wide-table spillover. */
  "data-table-spillover-force-disable"?: "true" | "false" | boolean;
  /** Markdown source to render. */
  markdown: string;
  /** Visual theme variant for the default slots. */
  theme?: "default" | "samantha";
  /** Event callbacks for links, images, code blocks, and grouped code bars. */
  eventCallbacks?: ElementEventCallbacks;
  /** Grouped markdown parsing configuration. */
  parsing?: MDRendererParsingOptions;
  /** Enables streaming text smoothing or customizes its behavior. */
  smooth?: boolean | SmoothOptions;
  /** Higher-level slot API that inserts or replaces content by source index or range. */
  textSlots?: TextSlot[];
  /** Low-level injection API measured against the source markdown. Prefer `textSlots` for new code. */
  insertedElements?: InsertedElementItem[];
  /** Shows a trailing ellipsis after the rendered content. */
  showEllipsis?: boolean;
  /** Shows the built-in streaming indicator after the rendered content. */
  showIndicator?: boolean;
  /** Configures default image rendering behavior. */
  imageOptions?: ImageOptions;
  /** Configures Mermaid rendering, streaming, and built-in interactions. */
  mermaidOptions?: MDRendererMermaidOptions;
  /** Automatically switches the root `dir` to RTL when the content is RTL-heavy. */
  autoFitRTL?: boolean;
  /** Configures grouped code-bar behavior for adjacent code blocks. */
  codeBarConfig?: CodeBarConfig;
  /**
   * Renders a left-side line number gutter inside every code block.
   * Off by default. Override per-block by replacing the `CodeBlock` slot.
   */
  showCodeLineNumbers?: boolean;
  /**
   * Initial expanded state for every code block's in-header expand chevron.
   * @default true
   */
  defaultCodeBlockExpanded?: boolean;
  /** Enables MDRenderer-compatible wide-table spillover into a wider outer container. */
  tableSpillover?: TableSpillover;
  /** Groups adjacent fenced code blocks into one CodeBar region. */
  adjacentCodeAsGroup?: boolean;
  /** Adds extra paragraph spacing when consecutive `<br>` elements appear. */
  forceBrInterSpacing?: boolean;
  /** Enhances clipboard output on root copy events. */
  enhancedCopy?: boolean;
  /** Controls link rendering, callbacks, and navigation. */
  linkPolicy?: MDRendererLinkCustomLinkAllowed;
  /**
   * 除默认的 http/https/mailto/tel 外，额外视为安全的协议。
   * 命中的链接按普通链接渲染，`originalHref` 交给 `onLinkClick` 接管导航。
   */
  allowedLinkProtocols?: readonly string[];
  /** Overrides built-in slot components. */
  slots?: MDRendererSlots;
  /** Overrides built-in UI copy. */
  translate?: MDRendererTranslate;
  /** Wraps slot rendering in an error boundary fallback. */
  catchSlotsError?: boolean;
  /** Adds custom AST plugins after the built-in pipeline is assembled. */
  astPlugins?: AstPluginsInput;
  /** Adds custom source plugins before parsing markdown. */
  sourcePlugins?: SourcePluginsInput;
  /** Custom renderer override for sanitized HTML nodes. */
  renderHtml?: RenderHtmlType;
  /** Lower-level raw HTML renderer override before the default HTML fallback. */
  renderRawHtml?: RenderRawHtmlType;
  /** Custom renderer for `data-inline` / `data-block` slot nodes. */
  renderDataSlot?: RenderDataSlotType;
  /** Called whenever the markdown AST changes. */
  onAstChange?: (ast?: MdastRoot) => void;
  /** Called after render hops with previous/current AST and text snapshots. */
  onHop?: OnHopCallback;
  /** Called once after the current markdown content has fully rendered. */
  onFinished?: OnFinishedCallback;
}

export type ParsedArtifacts = {
  markdownAst?: MdastRoot;
  htmlAst?: Root;
  source: string;
};

export type BuiltInPluginFactory = {
  source: () => ISourcePlugin[];
  ast: () => IAstPlugin[];
};
