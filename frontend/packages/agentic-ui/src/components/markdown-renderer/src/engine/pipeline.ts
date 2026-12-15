/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { Root as HastRoot } from "hast";
import type { Root as MdastRoot } from "mdast";
import { defaultSchema } from "rehype-sanitize";
import rehypeRaw from "rehype-raw";
import rehypeSanitize from "rehype-sanitize";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";

import type {
  AutoFixSyntaxConfig,
  InsertedElementItem,
  ParsedArtifacts,
} from "../types";
import type { AstPluginsInput, SourcePluginsInput } from "../plugins";

import { remarkGfmWithoutAutolinkLiteral } from "./gfm";
import { INSERTED_SLOT_TAG } from "./insertions";
import { findTrailingOpenFence } from "./fences";
import { resolveLinkProtocols } from "./utils";
import {
  buildAstPlugins,
  buildSourcePlugins,
  processAst,
  processSource,
  resolveAstPlugins,
  resolveSourcePlugins,
} from "./source";

const baseAllowedTags = ["span", "u", "br", INSERTED_SLOT_TAG];

const createSchema = (
  enabledHtmlTags?: string[] | boolean,
  allowedLinkProtocols?: readonly string[],
) => {
  const schema = structuredClone(defaultSchema) as typeof defaultSchema;
  const configuredTags = Array.isArray(enabledHtmlTags) ? enabledHtmlTags : [];
  const extraTags =
    enabledHtmlTags === true
      ? baseAllowedTags
      : [...baseAllowedTags, ...configuredTags];

  schema.tagNames = [...(schema.tagNames ?? []), ...extraTags];
  schema.protocols = {
    ...(schema.protocols ?? {}),
    href: [
      ...new Set([
        ...(schema.protocols?.href ?? []),
        ...resolveLinkProtocols(allowedLinkProtocols),
      ]),
    ],
  };
  schema.attributes = {
    ...(schema.attributes ?? {}),
    a: [
      ...((schema.attributes?.a as unknown[]) ?? []),
      "target",
      "rel",
    ] as never,
    img: [
      ...((schema.attributes?.img as unknown[]) ?? []),
      "width",
      "height",
    ] as never,
    code: [
      ...((schema.attributes?.code as unknown[]) ?? []),
      "dataMeta",
      "data-meta",
      "dataStreamStatus",
      "data-stream-status",
    ] as never,
    "data-inline": ["type", "value", "alt"] as never,
    "data-block": ["type", "value", "alt"] as never,
    [INSERTED_SLOT_TAG]: [
      "dataSlotIndex",
      "dataSlotText",
      "data-slot-index",
      "data-slot-text",
    ] as never,
  } as never;

  return schema;
};

const createMarkdownProcessor = ({
  footnote,
  dollarMath,
  indentedCode,
}: {
  footnote?: boolean;
  dollarMath?: boolean;
  indentedCode?: boolean;
}) =>
  unified()
    .use(remarkParse)
    .use(function disableIndentedCodePlugin() {
      if (indentedCode) {
        return;
      }

      const data = this.data();
      const micromarkExtensions =
        (data.micromarkExtensions as
          | Array<Record<string, unknown>>
          | undefined) ?? [];

      micromarkExtensions.push({
        disable: {
          null: ["codeIndented"],
        },
      });

      data.micromarkExtensions = micromarkExtensions;
    })
    .use(remarkGfmWithoutAutolinkLiteral, { footnote })
    .use(dollarMath === false ? () => undefined : remarkMath);

const createHtmlProcessor = ({
  enabledHtmlTags,
  enableDataSlot,
  allowedLinkProtocols,
}: {
  enabledHtmlTags?: string[] | boolean;
  enableDataSlot?: boolean;
  allowedLinkProtocols?: readonly string[];
}) =>
  unified()
    .use(remarkRehype, { allowDangerousHtml: true })
    .use(rehypeRaw)
    .use(
      rehypeSanitize,
      createSchema(
        enabledHtmlTags === true
          ? true
          : [
              ...(Array.isArray(enabledHtmlTags) ? enabledHtmlTags : []),
              ...(enableDataSlot ? ["data-inline", "data-block"] : []),
            ],
        allowedLinkProtocols,
      ),
    );

export interface ParseMarkdownOptions {
  markdown: string;
  autoFixSyntax?: boolean | AutoFixSyntaxConfig;
  insertedElements?: InsertedElementItem[];
  smartypants?: boolean;
  sourcePlugins?: SourcePluginsInput;
  astPlugins?: AstPluginsInput;
  autoSpacing?: boolean;
  breaks?: boolean;
  autolink?: boolean;
  enabledHtmlTags?: string[] | boolean;
  footnote?: boolean;
  dollarMath?: boolean;
  latexMath?: boolean;
  indentedCode?: boolean;
  enableDataSlot?: boolean;
  allowedLinkProtocols?: readonly string[];
}

export const parseMarkdown = ({
  markdown,
  autoFixSyntax,
  insertedElements,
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
  enableDataSlot,
  allowedLinkProtocols,
}: ParseMarkdownOptions): ParsedArtifacts => {
  const fixEnding =
    typeof autoFixSyntax === "object" && autoFixSyntax !== null
      ? autoFixSyntax.autoFixEnding
      : false;
  const aggressiveEmphasis =
    typeof autoFixSyntax === "object" && autoFixSyntax !== null
      ? Boolean(autoFixSyntax.aggressiveEmphasis)
      : false;

  const processedSource = processSource({
    source: markdown,
    insertedElements,
    sourcePlugins: resolveSourcePlugins(
      sourcePlugins,
      buildSourcePlugins({
        smartypants,
        autoFixEnding: Boolean(fixEnding),
        aggressiveEmphasis,
        latexMath,
      }),
    ),
    fixEnding,
  });

  const markdownProcessor = createMarkdownProcessor({
    footnote,
    dollarMath,
    indentedCode,
  });
  const parsed = markdownProcessor.parse(processedSource) as MdastRoot;
  const trailingOpenFence = findTrailingOpenFence(markdown);
  const codeNodes: Array<
    MdastRoot["children"][number] & {
      type: "code";
      meta?: string | null;
      data?: {
        hProperties?: Record<string, unknown>;
        [key: string]: unknown;
      };
    }
  > = [];
  const collectCodeNodes = (node: unknown) => {
    if (!node || typeof node !== "object") {
      return;
    }

    if ("type" in node && node.type === "code") {
      codeNodes.push(node as (typeof codeNodes)[number]);
    }

    if ("children" in node && Array.isArray(node.children)) {
      node.children.forEach(collectCodeNodes);
    }
  };

  collectCodeNodes(parsed);
  codeNodes.forEach((codeNode) => {
    if (!codeNode.meta) {
      return;
    }

    codeNode.data = {
      ...(codeNode.data ?? {}),
      hProperties: {
        ...(codeNode.data?.hProperties ?? {}),
        "data-meta": codeNode.meta,
      },
    };
  });

  if (trailingOpenFence) {
    const trailingCode = codeNodes.at(-1);
    if (trailingCode) {
      trailingCode.data = {
        ...(trailingCode.data ?? {}),
        hProperties: {
          ...(trailingCode.data?.hProperties ?? {}),
          "data-stream-status": "loading",
        },
      };
    }
  }
  const markdownAst = processAst({
    ast: parsed,
    source: processedSource,
    enabledHtmlTags,
    fixEnding,
    astPlugins: resolveAstPlugins(
      astPlugins,
      buildAstPlugins({
        autoSpacing,
        breaks,
        autolink,
        enabledHtmlTags,
        enableDataSlot,
        aggressiveEmphasis,
      }),
    ),
  });

  const htmlProcessor = createHtmlProcessor({
    enabledHtmlTags,
    enableDataSlot,
    allowedLinkProtocols,
  });
  const htmlAst = htmlProcessor.runSync(markdownAst) as HastRoot;

  return {
    markdownAst,
    htmlAst,
    source: processedSource,
  };
};
