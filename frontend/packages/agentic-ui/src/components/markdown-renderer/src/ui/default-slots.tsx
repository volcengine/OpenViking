/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { MDRendererSlotsWithRequired } from "../types";
import { Blockquote } from "../slots/blockquote";
import { BreakLine } from "../slots/break-line";
import { CodeBar } from "../slots/code-bar";
import { CodeBlock } from "../slots/code-block";
import { CodeBlockHeader } from "../slots/code-block-header";
import { Emphasis } from "../slots/emphasis";
import { Header } from "../slots/header";
import { ImageLight } from "../slots/image-light";
import { Indicator } from "../slots/indicator";
import { LightCodeBlockHighlighter } from "../slots/light-code-block-highlighter";
import { LightTex } from "../slots/light-tex";
import { Link } from "../slots/link";
import { List } from "../slots/list";
import { LightMermaid } from "../slots/light-mermaid";
import { Paragraph } from "../slots/paragraph";
import { SlotsErrorFallback } from "../slots/slots-error-fallback";
import { Strong } from "../slots/strong";
import { Table } from "../slots/table";

export const defaultSlots: MDRendererSlotsWithRequired = {
  SlotsErrorFallback,
  SlotsWrapper: null,
  BreakLine,
  Tex: LightTex,
  Mermaid: LightMermaid,
  CodeBlockHighlighter: LightCodeBlockHighlighter,
  CodeBlock,
  CodeBlockHeader,
  CodeBar,
  Table,
  Image: ImageLight,
  Indicator,
  Paragraph,
  Link,
  Emphasis,
  Strong,
  Header,
  List,
  Blockquote,
};
