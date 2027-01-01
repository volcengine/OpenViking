/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { Root, RootContent } from "mdast";

import { StandardNodeTypeEnum, type OnHopParams } from "../types";

const typeMapping: Partial<Record<RootContent["type"], StandardNodeTypeEnum>> =
  {
    thematicBreak: StandardNodeTypeEnum.Thematic,
    heading: StandardNodeTypeEnum.Heading,
    code: StandardNodeTypeEnum.CodeBlock,
    html: StandardNodeTypeEnum.Html,
    linkReference: StandardNodeTypeEnum.LinkDefRef,
    paragraph: StandardNodeTypeEnum.Paragraph,
    table: StandardNodeTypeEnum.Table,
    blockquote: StandardNodeTypeEnum.BlockQuote,
    list: StandardNodeTypeEnum.List,
    listItem: StandardNodeTypeEnum.ListItem,
    inlineCode: StandardNodeTypeEnum.InlineCode,
    emphasis: StandardNodeTypeEnum.Emphasis,
    strong: StandardNodeTypeEnum.Strong,
    link: StandardNodeTypeEnum.Link,
    image: StandardNodeTypeEnum.Image,
    delete: StandardNodeTypeEnum.StrikeThrough,
    text: StandardNodeTypeEnum.Text,
    math: StandardNodeTypeEnum.MathBlock,
    inlineMath: StandardNodeTypeEnum.InlineMath,
  };

const getLastNode = (
  node: Root | RootContent | undefined,
): RootContent | undefined => {
  if (!node) {
    return undefined;
  }

  if (
    "children" in node &&
    Array.isArray(node.children) &&
    node.children.length
  ) {
    return getLastNode(node.children[node.children.length - 1]);
  }

  return node as RootContent;
};

export const toStandardNodeType = (
  node: RootContent | undefined,
): StandardNodeTypeEnum =>
  node
    ? (typeMapping[node.type] ?? StandardNodeTypeEnum.Unknown)
    : StandardNodeTypeEnum.Empty;

export const buildHopParams = ({
  ast,
  prevAst,
  renderedText,
  prevRenderedText,
}: {
  ast?: Root;
  prevAst?: Root;
  renderedText: string;
  prevRenderedText: string;
}): OnHopParams => ({
  ast,
  prevAst,
  renderedText,
  prevRenderedText,
  prevEndNodeType: toStandardNodeType(getLastNode(prevAst)),
  endNodeType: toStandardNodeType(getLastNode(ast)),
});
