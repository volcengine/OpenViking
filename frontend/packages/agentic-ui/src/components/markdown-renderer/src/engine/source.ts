/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { Link, PhrasingContent, Root, Text } from "mdast";

import {
  BaseAstPlugin,
  BaseSourcePlugin,
  type AstPluginsInput,
  type IAstPlugin,
  type ISourcePlugin,
  type SourcePluginsInput,
  AstPluginPriority,
  SourcePluginPriority,
} from "../plugins";

import { INSERTED_SLOT_TAG } from "./insertions";
import { applyInsertedElements } from "./insertions";
import { asArray } from "./utils";
import { closeTrailingFence, splitMarkdownFenceSegments } from "./fences";

const PANDOC_INLINE_REGEX = /\\\([\s\S]+?\\\)/g;
const PANDOC_BLOCK_REGEX = /\\\[[\s\S]+?\\\]/g;
const DEFAULT_ALLOWED_HTML_TAGS = ["span", "u", "br", INSERTED_SLOT_TAG];

const autoCloseInlineCode = (source: string) => {
  const withoutFences = source.replace(/```+/g, "");
  const backticks = (withoutFences.match(/`/g) ?? []).length;
  return backticks % 2 === 0 ? source : `${source}\``;
};

// Replaces every non-newline character with a space so masked spans keep their
// line structure (needed by the fence/inline scanners) without contributing
// any delimiter characters to the count.
const blankNonNewline = (value: string) => value.replace(/[^\n]/g, " ");

// Blanks balanced inline-code spans (CommonMark backtick runs). An unterminated
// run is treated as open-until-end, mirroring `autoCloseInlineCode` which will
// close it before the count runs.
const maskInlineCodeSpans = (source: string) => {
  const chars = [...source];

  let index = 0;
  while (index < chars.length) {
    if (chars[index] !== "`") {
      index += 1;
      continue;
    }

    let runLength = 0;
    while (chars[index + runLength] === "`") {
      runLength += 1;
    }

    let cursor = index + runLength;
    let closeIndex = -1;
    while (cursor < chars.length) {
      if (chars[cursor] !== "`") {
        cursor += 1;
        continue;
      }

      let closeLength = 0;
      while (chars[cursor + closeLength] === "`") {
        closeLength += 1;
      }

      if (closeLength === runLength) {
        closeIndex = cursor;
        break;
      }

      cursor += closeLength;
    }

    const end = closeIndex === -1 ? chars.length : closeIndex + runLength;
    for (let position = index; position < end; position += 1) {
      if (chars[position] !== "\n") {
        chars[position] = " ";
      }
    }
    index = end;
  }

  return chars.join("");
};

// Produces a counting-only view of the source where fenced code, inline code
// and math spans are blanked out. The real source is never mutated; the mask
// only prevents `autoCloseDelimiter` from counting `*`/`~` that live inside
// non-prose regions (G2 context awareness).
const maskNonProseSpans = (source: string) => {
  let masked = splitMarkdownFenceSegments(source)
    .map((segment) =>
      segment.type === "fence" ? blankNonNewline(segment.value) : segment.value,
    )
    .join("");

  masked = maskInlineCodeSpans(masked);
  masked = masked.replace(/\$\$[\s\S]*?\$\$/g, blankNonNewline);
  masked = masked.replace(/\$[^\n$]+\$/g, blankNonNewline);

  return masked;
};

const autoCloseDelimiter = (source: string, delimiter: string) => {
  const escaped = delimiter.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const count = (
    maskNonProseSpans(source).match(new RegExp(escaped, "g")) ?? []
  ).length;
  return count % 2 === 0 ? source : `${source}${delimiter}`;
};

// G3 detector (opt-in). Returns true when the tail holds an *unclosed* strong
// opener (`**`/`__`) that is immediately followed by whitespace + content — the
// left-flanking case CommonMark refuses to open. When set, the string layer
// must NOT blindly append `**`/`*` (that shreds the text node); the AST plugin
// reconstructs a real <strong> instead. Empty content (a lone `** *`, which
// parses to a thematic break) is intentionally excluded.
const isTrailingSpaceFlankingStrong = (source: string) => {
  const masked = maskNonProseSpans(source);
  const openerCount = (masked.match(/\*\*|__/g) ?? []).length;
  if (openerCount % 2 === 0) {
    return false;
  }

  const lastOpener = Math.max(
    masked.lastIndexOf("**"),
    masked.lastIndexOf("__"),
  );
  if (lastOpener === -1) {
    return false;
  }

  const tail = source.slice(lastOpener + 2);
  return /^[ \t]+\S/.test(tail) && !tail.includes("\n");
};

const autoCloseLinks = (source: string) => {
  let next = source;

  next = next.replace(
    /(^|\n)(!\[[^\]\n]*\]\([^)\n]*|\[[^\]\n]+\]\([^)\n]*)(?=\n|$)/g,
    (_, prefix: string, fragment: string) => `${prefix}${fragment})`,
  );

  if (/\[[^\]]*$/.test(next)) {
    next += "]";
  }

  if (/!\[[^\]]*$/.test(next)) {
    next += "]";
  }

  if (/\[[^\]]+\]\([^)]*$/.test(next)) {
    next += ")";
  }

  if (/!\[[^\]]*\]\([^)]*$/.test(next)) {
    next += ")";
  }

  if (/\[\^[^\]]*$/.test(next)) {
    next += "]";
  }

  return next;
};

// G1: a still-streaming image such as `![alt](https://cdn/i` would otherwise be
// closed with the truncated URL and fire a broken request. Instead we drop the
// half URL and emit `![alt]()` so the Image slot can render a placeholder until
// the real src arrives. Only the trailing (unclosed) image is rewritten; links
// keep their existing close-paren behavior (a half href is harmless).
const repairIncompleteImage = (source: string) =>
  source.replace(
    /(!\[[^\]\n]*\]\()([^)\n]*)$/,
    (_, open: string) => `${open})`,
  );

// G4b: a lone trailing backslash (odd run at end of source) is a dangling
// escape mid-stream. Escaped pairs `\\` are preserved; only an unpaired final
// backslash is trimmed so it neither swallows the next char nor renders raw.
const trimDanglingBackslash = (source: string) => {
  const match = source.match(/\\+$/);
  if (!match || match[0].length % 2 === 0) {
    return source;
  }
  return source.slice(0, -1);
};

const autoCloseDollarMath = (source: string) => {
  const displayCount = (source.match(/\$\$/g) ?? []).length;
  if (displayCount % 2 !== 0) {
    return `${source}$$`;
  }

  let inlineCount = 0;

  for (let index = 0; index < source.length; index += 1) {
    if (
      source[index] === "$" &&
      source[index - 1] !== "$" &&
      source[index + 1] !== "$"
    ) {
      inlineCount += 1;
    }
  }

  return inlineCount % 2 === 0 ? source : `${source}$`;
};

const escapeDanglingHtml = (source: string) =>
  source.replace(/<([a-z][\w-]*)([^<>]*)$/i, "&lt;$1$2");

const repairMarkdownTextTail = (source: string, aggressiveEmphasis = false) => {
  let next = source;
  next = repairIncompleteImage(next);
  next = autoCloseLinks(next);
  next = autoCloseInlineCode(next);

  // With aggressiveEmphasis on, a trailing space-flanking strong opener is left
  // untouched here so the AST plugin can rebuild a real <strong>; blindly
  // appending `**`/`*` would shred the text node and defeat the reconstruction.
  if (!(aggressiveEmphasis && isTrailingSpaceFlankingStrong(next))) {
    next = autoCloseDelimiter(next, "**");
    next = autoCloseDelimiter(next, "*");
  }

  next = autoCloseDelimiter(next, "~~");
  next = autoCloseDollarMath(next);
  next = trimDanglingBackslash(next);
  next = escapeDanglingHtml(next);
  return next;
};

const repairLegacyMarkdownTail = (
  source: string,
  aggressiveEmphasis = false,
) => {
  let next = source;
  next = repairIncompleteImage(next);
  next = autoCloseLinks(next);
  next = autoCloseInlineCode(next);

  if (!(aggressiveEmphasis && isTrailingSpaceFlankingStrong(next))) {
    next = autoCloseDelimiter(next, "**");
    next = autoCloseDelimiter(next, "*");
  }

  next = autoCloseDelimiter(next, "~~");
  next = autoCloseDollarMath(next);
  next = closeTrailingFence(next);
  next = trimDanglingBackslash(next);
  next = escapeDanglingHtml(next);
  return next;
};

const repairMarkdownTail = (source: string, aggressiveEmphasis = false) => {
  const segments = splitMarkdownFenceSegments(source);
  const hasMermaid = segments.some(
    (segment) =>
      segment.type === "fence" &&
      segment.fence.language.toLowerCase() === "mermaid",
  );

  if (!hasMermaid) {
    return repairLegacyMarkdownTail(source, aggressiveEmphasis);
  }

  return segments
    .map((segment) => {
      if (segment.type === "text") {
        return repairMarkdownTextTail(segment.value, aggressiveEmphasis);
      }

      return segment.closed ? segment.value : closeTrailingFence(segment.value);
    })
    .join("");
};

const removeLongSpaces = (source: string) => {
  let insideFence = false;

  return source
    .split("\n")
    .map((line) => {
      if (/^\s*```/.test(line)) {
        insideFence = !insideFence;
        return line;
      }

      if (insideFence) {
        return line;
      }

      const leading = line.match(/^[ \t]*/)?.[0] ?? "";
      const content = line.slice(leading.length);

      return `${leading}${content.replace(/(\S)[ \t]{3,}(\S)/g, "$1  $2")}`;
    })
    .join("\n");
};

const STANDALONE_HTML_TAG_REGEX =
  /^<\/?[A-Za-z][\w:-]*(?:\s+[A-Za-z_:][\w:.-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?>$/;

const MARKDOWN_BLOCK_START_REGEXES = [
  /^(?:`{3,}|~{3,})/,
  /^#{1,6}(?:\s|$)/,
  /^>\s?/,
  /^[-+*]\s+/,
  /^\d+[.)]\s+/,
  /^(?:-{3,}|\*{3,}|_{3,})(?:\s+[-*_]+)*$/,
];

const startsMarkdownBlock = (line: string) => {
  const trimmed = line.trimStart();
  return MARKDOWN_BLOCK_START_REGEXES.some((pattern) => pattern.test(trimmed));
};

// CommonMark treats standalone HTML tag lines as blocks that consume following markdown
// until a blank line. Insert one when the next line starts a new markdown block.
const separateStandaloneHtmlFromFollowingBlocks = (source: string) => {
  let insideFence = false;
  const lines = source.split("\n");
  const next: string[] = [];

  lines.forEach((line, index) => {
    if (/^\s*(?:`{3,}|~{3,})/.test(line)) {
      insideFence = !insideFence;
      next.push(line);
      return;
    }

    next.push(line);

    if (insideFence) {
      return;
    }

    const trimmed = line.trim();
    const following = lines[index + 1];

    if (
      !trimmed ||
      !following ||
      !STANDALONE_HTML_TAG_REGEX.test(trimmed) ||
      following.trim() === "" ||
      !startsMarkdownBlock(following)
    ) {
      return;
    }

    next.push(line.match(/^[ \t]*/)?.[0] ?? "");
  });

  return next.join("\n");
};

const convertPandocLatex = (source: string) =>
  source
    .replace(PANDOC_BLOCK_REGEX, (_, content: string) => `$$${content}$$`)
    .replace(PANDOC_INLINE_REGEX, (_, content: string) => `$${content}$`);

const smartPunctuation = (source: string) => {
  let insideFence = false;
  return source
    .split("\n")
    .map((line) => {
      if (/^\s*```/.test(line)) {
        insideFence = !insideFence;
        return line;
      }
      if (insideFence) {
        return line;
      }
      return line.replace(/\.\.\./g, "…").replace(/--/g, "—");
    })
    .join("\n");
};

const AUTOLINK_OPEN_TO_CLOSE: Record<string, string> = {
  "(": ")",
  "[": "]",
  "{": "}",
  "<": ">",
};
const AUTOLINK_OPEN_CHARS = Object.keys(AUTOLINK_OPEN_TO_CLOSE);
const AUTOLINK_CLOSE_CHARS = Object.values(AUTOLINK_OPEN_TO_CLOSE);
const AUTOLINK_UNREASONABLE_SUFFIX = new Set([
  ".",
  ",",
  "!",
  "?",
  "'",
  ":",
  ";",
  "@",
  "#",
]);
const ASCII_URL_SPECIAL_CHARACTERS = new Set(":/?#[]@!$&'()*+,;=%._~{}|^<>-");
const ASCII_ALPHANUMERIC_REGEX = /^[A-Za-z0-9]$/;
const BARE_AUTOLINK_PREFIX_REGEX = /^(?:https?:\/\/|www\.)/i;
const BARE_AUTOLINK_SEARCH_REGEX = /(?:https?:\/\/|www\.)(?=[A-Za-z0-9])/gi;
const BARE_EMAIL_SEARCH_REGEX = /[-.\w+]+@[-\w]+(?:\.[-\w]+)+/gu;
const BARE_EMAIL_BOUNDARY_REGEX = /[\s\p{P}\p{S}]/u;

const isAsciiUrlCharacter = (value: string) =>
  ASCII_ALPHANUMERIC_REGEX.test(value) ||
  ASCII_URL_SPECIAL_CHARACTERS.has(value);

const getAsciiUrlPrefix = (value: string) => {
  let index = 0;

  while (index < value.length && isAsciiUrlCharacter(value[index] ?? "")) {
    index += 1;
  }

  return value.slice(0, index);
};

const getReasonableAutolinkText = (value: string) => {
  const candidate = getAsciiUrlPrefix(value);
  let index = -1;
  const stack: Array<{ char: string; index: number }> = [];

  for (
    let currentIndex = 0;
    currentIndex < candidate.length;
    currentIndex += 1
  ) {
    const char = candidate[currentIndex] ?? "";

    if (AUTOLINK_OPEN_CHARS.includes(char)) {
      stack.push({ char, index: currentIndex });
      continue;
    }

    if (!AUTOLINK_CLOSE_CHARS.includes(char)) {
      continue;
    }

    if (!stack.length) {
      index = currentIndex;
      break;
    }

    const lastOpen = stack[stack.length - 1];

    if (char === AUTOLINK_OPEN_TO_CLOSE[lastOpen.char]) {
      stack.pop();
    } else {
      index = stack[0]?.index ?? currentIndex;
      break;
    }
  }

  if (stack.length) {
    index = stack[0]?.index ?? candidate.length;
  }

  if (index === -1) {
    index = candidate.length;
  }

  while (
    index > 1 &&
    AUTOLINK_UNREASONABLE_SUFFIX.has(candidate[index - 1] ?? "")
  ) {
    index -= 1;
  }

  return candidate.slice(0, index);
};

const isBareAutolink = (node: Link, source: string) => {
  if (
    node.title ||
    node.children.length !== 1 ||
    node.children[0]?.type !== "text" ||
    !BARE_AUTOLINK_PREFIX_REGEX.test(node.children[0].value)
  ) {
    return false;
  }

  const startOffset = node.position?.start.offset;

  if (typeof startOffset !== "number") {
    return false;
  }

  const startCharacter = source[startOffset];

  return startCharacter !== "[" && startCharacter !== "<";
};

const splitAutolinkPosition = (
  position: Link["position"],
  prefixLength: number,
) => {
  if (!position) {
    return {};
  }

  const boundary = {
    line: position.start.line,
    column: position.start.column + prefixLength,
    ...(typeof position.start.offset === "number"
      ? { offset: position.start.offset + prefixLength }
      : {}),
  };

  return {
    linkPosition: {
      start: position.start,
      end: boundary,
    },
    suffixPosition: {
      start: boundary,
      end: position.end,
    },
  };
};

const splitAutolink = (
  node: Link,
  source: string,
): PhrasingContent[] | null => {
  if (!isBareAutolink(node, source)) {
    return null;
  }

  const textNode = node.children[0] as Text;
  const nextText = getReasonableAutolinkText(textNode.value);

  if (!nextText || nextText === textNode.value) {
    return null;
  }

  const trailingLength = textNode.value.length - nextText.length;
  const suffix = textNode.value.slice(nextText.length);
  const nextUrl = node.url.slice(
    0,
    Math.max(0, node.url.length - trailingLength),
  );
  const { linkPosition, suffixPosition } = splitAutolinkPosition(
    node.position,
    nextText.length,
  );

  return [
    {
      ...node,
      url: nextUrl,
      position: linkPosition,
      children: [
        {
          ...textNode,
          value: nextText,
          position: linkPosition,
        },
      ],
    },
    {
      type: "text",
      value: suffix,
      position: suffixPosition,
    },
  ];
};

const completeBareAutolinkUrl = (value: string) =>
  /^www\./i.test(value) ? `http://${value}` : value;

const splitTextBareUrlAutolinks = (node: Text): PhrasingContent[] | null => {
  const value = node.value;
  const nodes: PhrasingContent[] = [];
  let cursor = 0;

  BARE_AUTOLINK_SEARCH_REGEX.lastIndex = 0;

  while (true) {
    const result = BARE_AUTOLINK_SEARCH_REGEX.exec(value);

    if (!result) {
      break;
    }

    const index = result.index;

    if (index > cursor) {
      nodes.push({
        type: "text",
        value: value.slice(cursor, index),
      });
    }

    const linkText = getReasonableAutolinkText(value.slice(index));

    if (!linkText) {
      nodes.push({
        type: "text",
        value: value[index] ?? "",
      });
      cursor = index + 1;
      BARE_AUTOLINK_SEARCH_REGEX.lastIndex = cursor;
      continue;
    }

    nodes.push({
      type: "link",
      url: completeBareAutolinkUrl(linkText),
      children: [
        {
          type: "text",
          value: linkText,
        },
      ],
    });

    cursor = index + linkText.length;
    BARE_AUTOLINK_SEARCH_REGEX.lastIndex = cursor;
  }

  if (cursor === 0) {
    return null;
  }

  if (cursor < value.length) {
    nodes.push({
      type: "text",
      value: value.slice(cursor),
    });
  }

  return nodes;
};

const hasBareEmailBoundary = (value: string, index: number) => {
  if (index === 0) {
    return true;
  }

  let previousIndex = index - 1;
  const previousCodeUnit = value.charCodeAt(previousIndex);

  if (
    previousIndex > 0 &&
    previousCodeUnit >= 0xdc00 &&
    previousCodeUnit <= 0xdfff
  ) {
    const leadingCodeUnit = value.charCodeAt(previousIndex - 1);

    if (leadingCodeUnit >= 0xd800 && leadingCodeUnit <= 0xdbff) {
      previousIndex -= 1;
    }
  }

  const previous = value.slice(previousIndex, index);
  return previous !== "/" && BARE_EMAIL_BOUNDARY_REGEX.test(previous);
};

const splitTextBareEmailAutolinks = (node: Text): PhrasingContent[] | null => {
  const value = node.value;
  const nodes: PhrasingContent[] = [];
  let cursor = 0;

  BARE_EMAIL_SEARCH_REGEX.lastIndex = 0;

  while (true) {
    const result = BARE_EMAIL_SEARCH_REGEX.exec(value);

    if (!result) {
      break;
    }

    const email = result[0];
    const index = result.index;
    const domain = email.slice(email.indexOf("@") + 1);

    if (!hasBareEmailBoundary(value, index) || /[-\d_]$/.test(domain)) {
      continue;
    }

    if (index > cursor) {
      nodes.push({
        type: "text",
        value: value.slice(cursor, index),
      });
    }

    nodes.push({
      type: "link",
      url: `mailto:${email}`,
      children: [
        {
          type: "text",
          value: email,
        },
      ],
    });

    cursor = index + email.length;
  }

  if (cursor === 0) {
    return null;
  }

  if (cursor < value.length) {
    nodes.push({
      type: "text",
      value: value.slice(cursor),
    });
  }

  return nodes;
};

const splitTextBareAutolinks = (node: Text): PhrasingContent[] | null => {
  const urlNodes = splitTextBareUrlAutolinks(node) ?? [node];
  const nodes = urlNodes.flatMap((item) =>
    item.type === "text"
      ? (splitTextBareEmailAutolinks(item as Text) ?? [item])
      : [item],
  );

  return nodes.length === 1 && nodes[0] === node ? null : nodes;
};

class RepairTailSourcePlugin extends BaseSourcePlugin {
  name = "repair_tail";

  constructor(private readonly aggressiveEmphasis = false) {
    super();
  }

  config = {
    fixEndingOnly: true,
    priority: SourcePluginPriority.BeforeAll,
  };

  modifier = ({ source }: { source: string }) =>
    repairMarkdownTail(source, this.aggressiveEmphasis);
}

class NormalizeWhitespaceSourcePlugin extends BaseSourcePlugin {
  name = "normalize_whitespace";

  config = {
    priority: SourcePluginPriority.Normal,
  };

  modifier = ({ source }: { source: string }) => removeLongSpaces(source);
}

class NormalizeStandaloneHtmlBoundariesSourcePlugin extends BaseSourcePlugin {
  name = "normalize_standalone_html_boundaries";

  config = {
    priority: SourcePluginPriority.Normal,
  };

  modifier = ({ source }: { source: string }) =>
    separateStandaloneHtmlFromFollowingBlocks(source);
}

class PandocMathSourcePlugin extends BaseSourcePlugin {
  name = "pandoc_math";

  modifier = ({ source }: { source: string }) => convertPandocLatex(source);
}

class SmartPunctuationSourcePlugin extends BaseSourcePlugin {
  name = "smartypants";

  modifier = ({ source }: { source: string }) => smartPunctuation(source);
}

class AutoSpacingAstPlugin extends BaseAstPlugin {
  name = "auto_spacing";

  config = {
    priority: AstPluginPriority.After,
  };

  modifier = (ast: Root) => {
    const walk = (node: unknown) => {
      if (!node || typeof node !== "object") {
        return;
      }

      if ("type" in node && node.type === "text" && "value" in node) {
        const current = node.value;
        if (typeof current === "string") {
          node.value = current
            .replace(
              /([\u3000-\u9fff\uac00-\ud7af\uf900-\ufaff])([A-Za-z0-9])/g,
              "$1 $2",
            )
            .replace(
              /([A-Za-z0-9])([\u3000-\u9fff\uac00-\ud7af\uf900-\ufaff])/g,
              "$1 $2",
            );
        }
      }

      if ("children" in node && Array.isArray(node.children)) {
        node.children.forEach(walk);
      }
    };

    walk(ast);
  };
}

class SoftBreakAstPlugin extends BaseAstPlugin {
  name = "soft_breaks";

  config = {
    priority: AstPluginPriority.Normal,
  };

  modifier = (ast: Root) => {
    const splitTextNode = (value: string) => {
      const fragments = value.split("\n");
      const nodes: Array<{ type: "text"; value: string } | { type: "break" }> =
        [];

      fragments.forEach((fragment, index) => {
        if (fragment) {
          nodes.push({
            type: "text",
            value: fragment,
          });
        }

        if (index < fragments.length - 1) {
          nodes.push({ type: "break" });
        }
      });

      return nodes;
    };

    const walk = (node: unknown) => {
      if (
        !node ||
        typeof node !== "object" ||
        !("children" in node) ||
        !Array.isArray(node.children)
      ) {
        return;
      }

      node.children = node.children.flatMap((child) => {
        if (
          child &&
          typeof child === "object" &&
          "type" in child &&
          child.type === "text" &&
          typeof child.value === "string" &&
          child.value.includes("\n")
        ) {
          return splitTextNode(child.value);
        }

        walk(child);
        return [child];
      });
    };

    walk(ast);
  };
}

const matchHtmlTagName = (value: string) =>
  value.match(/<\/?([a-zA-Z][\w-]*)/)?.[1]?.toLowerCase();

class EscapeUnsupportedHtmlAstPlugin extends BaseAstPlugin {
  name = "escape_unsupported_html";

  constructor(private readonly allowedTags: true | string[]) {
    super();
  }

  config = {
    priority: AstPluginPriority.BeforeAll,
  };

  modifier = (ast: Root) => {
    if (this.allowedTags === true) {
      return;
    }

    const allowed = new Set<string>(this.allowedTags);

    const visit = (node: unknown) => {
      if (
        !node ||
        typeof node !== "object" ||
        !("children" in node) ||
        !Array.isArray(node.children)
      ) {
        return;
      }

      node.children = node.children.map((child) => {
        if (
          child &&
          typeof child === "object" &&
          "type" in child &&
          child.type === "html"
        ) {
          const tagName =
            typeof child.value === "string"
              ? matchHtmlTagName(child.value)
              : undefined;

          if (!tagName || !allowed.has(tagName)) {
            return {
              type: "text",
              value: String(child.value ?? ""),
            };
          }
        }

        visit(child);
        return child;
      });
    };

    visit(ast);
  };
}

class NormalizeBareAutolinkAstPlugin extends BaseAstPlugin {
  name = "normalize_bare_autolink";

  config = {
    priority: AstPluginPriority.Before,
  };

  modifier = (ast: Root, { source }: { source: string }) => {
    const walk = (node: unknown) => {
      if (
        !node ||
        typeof node !== "object" ||
        !("children" in node) ||
        !Array.isArray(node.children)
      ) {
        return;
      }

      node.children = node.children.flatMap((child) => {
        if (child && typeof child === "object" && "type" in child) {
          if (child.type === "link") {
            const replacement = splitAutolink(child as Link, source);

            if (replacement) {
              return replacement.flatMap((item) =>
                item.type === "text"
                  ? (splitTextBareAutolinks(item as Text) ?? [item])
                  : [item],
              );
            }

            return [child];
          }

          if (child.type === "text") {
            const replacement = splitTextBareAutolinks(child as Text);

            if (replacement) {
              return replacement;
            }
          }

          walk(child);
        }

        return [child];
      });
    };

    walk(ast);
  };
}

class DisableAutolinkAstPlugin extends BaseAstPlugin {
  name = "disable_autolink";

  modifier = (ast: Root) => {
    const walk = (node: unknown) => {
      if (!node || typeof node !== "object") {
        return;
      }

      if ("children" in node && Array.isArray(node.children)) {
        node.children = node.children.map((child) => {
          if (
            child &&
            typeof child === "object" &&
            "type" in child &&
            child.type === "link" &&
            "url" in child &&
            Array.isArray(child.children) &&
            child.children.length === 1 &&
            child.children[0]?.type === "text" &&
            child.children[0].value === child.url
          ) {
            return {
              type: "text",
              value: child.url,
            };
          }

          walk(child);
          return child;
        });
      }
    };

    walk(ast);
  };
}

/**
 * G3 (opt-in). Reconstructs a trailing space-flanking strong opener into a real
 * <strong> node. CommonMark's left-flanking rule refuses to open emphasis when
 * `**` is followed by whitespace, so `** *重点` stays inert text at the string
 * layer. Mirroring @flow-web/md-box, we operate only on the bottom-right-most
 * text node (the streaming tail) and only when it ends with `** <content>`.
 * A lone `** *` never reaches here — it parses to a thematic break, not a
 * paragraph text node — so empty content is safe by construction.
 */
class SpaceFlankingStrongAstPlugin extends BaseAstPlugin {
  name = "space_flanking_strong";

  config = {
    priority: AstPluginPriority.Before,
  };

  modifier = (ast: Root) => {
    type TextTarget = { parent: { children: unknown[] }; index: number };
    let target: TextTarget | null = null;

    const walk = (
      node: unknown,
      parent: { children: unknown[] } | null,
      index: number,
    ) => {
      if (!node || typeof node !== "object") {
        return;
      }

      if ("children" in node && Array.isArray(node.children)) {
        node.children.forEach((child, childIndex) =>
          walk(child, node as { children: unknown[] }, childIndex),
        );
        return;
      }

      if ("type" in node && node.type === "text" && parent) {
        // Document-order traversal keeps the last visited text node as target.
        target = { parent, index };
      }
    };

    walk(ast, null, -1);
    const found = target as TextTarget | null;
    if (!found) {
      return;
    }

    const { parent, index } = found;
    const textNode = parent.children[index] as {
      type: "text";
      value: string;
    };
    if (typeof textNode.value !== "string") {
      return;
    }

    // Only act on a genuinely UNCLOSED opener: an odd count of `**`/`__` in the
    // node. Balanced literals such as `a ** b ** c` (even count) are left alone.
    const openerCount = (textNode.value.match(/\*\*|__/g) ?? []).length;
    if (openerCount % 2 === 0) {
      return;
    }

    const match = textNode.value.match(
      /^(?<prefix>[\s\S]*?)(?:\*\*|__)[ \t]+(?<content>\S[^\n]*)$/,
    );
    if (!match?.groups) {
      return;
    }

    const { prefix } = match.groups;
    // Drop a leading stray delimiter run (e.g. the `*` in `** *重点`) so the
    // rebuilt strong holds clean prose rather than a dangling marker.
    const content = match.groups.content.replace(/^[*_\s]+/, "");
    if (!content) {
      return;
    }

    const replacement: unknown[] = [];
    if (prefix) {
      replacement.push({ type: "text", value: prefix });
    }
    replacement.push({
      type: "strong",
      children: [{ type: "text", value: content }],
    });

    parent.children.splice(index, 1, ...replacement);
  };
}

export const buildSourcePlugins = ({
  smartypants,
  autoFixEnding,
  aggressiveEmphasis,
  latexMath,
}: {
  smartypants?: boolean;
  autoFixEnding?: boolean;
  aggressiveEmphasis?: boolean;
  latexMath?: boolean;
}) => {
  const plugins: ISourcePlugin[] = [
    new NormalizeWhitespaceSourcePlugin(),
    new NormalizeStandaloneHtmlBoundariesSourcePlugin(),
  ];

  if (latexMath !== false) {
    plugins.push(new PandocMathSourcePlugin());
  }

  if (smartypants) {
    plugins.push(new SmartPunctuationSourcePlugin());
  }

  if (autoFixEnding) {
    plugins.push(new RepairTailSourcePlugin(aggressiveEmphasis));
  }

  return plugins.sort(
    (left, right) =>
      (left.config.priority ?? SourcePluginPriority.Normal) -
      (right.config.priority ?? SourcePluginPriority.Normal),
  );
};

export const buildAstPlugins = ({
  autoSpacing,
  breaks,
  autolink,
  enabledHtmlTags,
  enableDataSlot,
  aggressiveEmphasis,
}: {
  autoSpacing?: boolean;
  breaks?: boolean;
  autolink?: boolean;
  enabledHtmlTags?: string[] | boolean;
  enableDataSlot?: boolean;
  aggressiveEmphasis?: boolean;
}) => {
  const allowedTags: true | string[] =
    enabledHtmlTags === true
      ? true
      : [
          ...DEFAULT_ALLOWED_HTML_TAGS,
          ...(Array.isArray(enabledHtmlTags) ? enabledHtmlTags : []),
          ...(enableDataSlot ? ["data-inline", "data-block"] : []),
        ];

  const plugins: IAstPlugin[] = [
    new EscapeUnsupportedHtmlAstPlugin(allowedTags),
  ];

  if (aggressiveEmphasis) {
    plugins.push(new SpaceFlankingStrongAstPlugin());
  }

  if (autolink !== false) {
    plugins.push(new NormalizeBareAutolinkAstPlugin());
  }

  if (breaks !== false) {
    plugins.push(new SoftBreakAstPlugin());
  }

  if (autoSpacing !== false) {
    plugins.push(new AutoSpacingAstPlugin());
  }

  if (autolink === false) {
    plugins.push(new DisableAutolinkAstPlugin());
  }

  return plugins.sort(
    (left, right) =>
      (left.config.priority ?? AstPluginPriority.Normal) -
      (right.config.priority ?? AstPluginPriority.Normal),
  );
};

export const resolveSourcePlugins = (
  input: SourcePluginsInput | undefined,
  current: ISourcePlugin[],
) => {
  if (!input) {
    return current;
  }

  return typeof input === "function" ? input(current) : [...current, ...input];
};

export const resolveAstPlugins = (
  input: AstPluginsInput | undefined,
  current: IAstPlugin[],
) => {
  if (!input) {
    return current;
  }

  return typeof input === "function" ? input(current) : [...current, ...input];
};

export const processSource = ({
  source,
  insertedElements,
  sourcePlugins,
  fixEnding,
}: {
  source: string;
  insertedElements?: Parameters<typeof applyInsertedElements>[1];
  sourcePlugins: ISourcePlugin[];
  fixEnding?: boolean;
}) => {
  const withSlots = insertedElements?.length
    ? applyInsertedElements(source, insertedElements)
    : source;

  return sourcePlugins
    .filter((plugin) => (plugin.config.fixEndingOnly ? fixEnding : true))
    .reduce((current, plugin) => {
      plugin.before(current);
      const next = asArray(plugin.modifier).reduce((value, modifier) => {
        plugin.beforeEach(value);
        const result = modifier({ source: value });
        plugin.afterEach(result);
        return result;
      }, current);
      plugin.after(next);
      return next;
    }, withSlots);
};

export const processAst = ({
  ast,
  source,
  enabledHtmlTags,
  astPlugins,
  fixEnding,
}: {
  ast: Root;
  source: string;
  enabledHtmlTags?: string[] | boolean;
  astPlugins: IAstPlugin[];
  fixEnding?: boolean;
}) =>
  astPlugins
    .filter((plugin) => (plugin.config.fixEndingOnly ? fixEnding : true))
    .reduce((current, plugin) => {
      plugin.before(current);
      const next = asArray(plugin.modifier).reduce((tree, modifier) => {
        plugin.beforeEach(tree);
        const result =
          modifier(tree, {
            source,
            enabledHtmlTags,
            fixEnding,
          }) ?? tree;
        plugin.afterEach(result);
        return result;
      }, current);
      plugin.after(next);
      return next;
    }, ast);
