/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
"use client";

import { useConfig } from "../../../../config-provider";
/* eslint-disable @typescript-eslint/no-explicit-any */
import type React from "react";

import { Node, mergeAttributes, InputRule, nodePasteRule } from "@tiptap/core";
import type { NodeViewProps } from "@tiptap/react";
import { ReactNodeViewRenderer, NodeViewWrapper } from "@tiptap/react";
import { Tooltip } from "@arco-design/web-react";
import { IconLink } from "@arco-design/web-react/icon/index.js";

import type RichTextEditor from "../editor";
import { getCustomSlotAttribute, getExtraAttribute } from "../utils";
import type { LinkParser, linkTagConfig } from "../interface";
import { ERichTextType } from "../../../../rich-text-block/rich-text";

/* -------------------------------------------------------------------------- */
/*                              URL 匹配 / 清洗                                */
/* -------------------------------------------------------------------------- */

/**
 * URL 主体字符集（RFC3986 白名单 + 常见扩展）
 * - 只允许 ASCII 范围内合法 URL 字符
 * - 一旦遇到中文 / 中文标点 / 空白 / 引号 等，正则立即结束匹配，
 *   从而保证 `https://a.com/x和https://b.com/y` 会被切成两段
 * - 不包含中英文括号、句末标点（,.;:!?），交给 sanitizeUrl 在尾部进一步处理
 */
const URL_BODY_CHARS = "[A-Za-z0-9\\-._~:/?#@!$&*+=%]+";

/** 粘贴规则：匹配文中所有独立 URL */
export const URL_PASTE_REGEX = new RegExp(
  `https?:\\/\\/${URL_BODY_CHARS}`,
  "gi",
);

/**
 * 输入规则：用户敲完 URL 后输入空格 / 换行触发
 * 第 1 组捕获 URL 主体（不含尾随分隔符）
 */
export const URL_INPUT_REGEX = new RegExp(
  `(https?:\\/\\/${URL_BODY_CHARS})(\\s)$`,
  "i",
);

/** URL 末尾可能带的标点 / 括号，需要剥离 */
const TRAILING_PUNCTUATION_REGEX = /[,.;:!?)\]}>'"`]+$/;

/** 配对括号校验：成对的 ( [ { 时保留尾部对应右括号 */
const PAIRED_OPENERS: Record<string, string> = {
  ")": "(",
  "]": "[",
  "}": "{",
};

export function sanitizeUrl(raw: string): string {
  let url = raw;
  // 反复剥离尾部标点直到稳定
  let prev: string;
  do {
    prev = url;
    const tail = url[url.length - 1] ?? "";
    const opener = PAIRED_OPENERS[tail];
    // 若结尾是 ) ] }，且 URL 中存在对应左括号成对，则保留
    if (opener && url.split(opener).length > url.split(tail).length) {
      break;
    }
    url = url.replace(TRAILING_PUNCTUATION_REGEX, "");
  } while (url !== prev);
  return url;
}

/** 校验并规范化外部跳转 URL，仅允许 http/https 协议 */
export function resolveSafeHttpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

/** 从 URL 推断展示文案：统一显示 host[+path]，超长由 CSS ellipsis 处理 */
export function getLinkDisplay(src: string): string {
  try {
    const u = new URL(src);
    const host = u.hostname.replace(/^www\./, "");
    const path = u.pathname === "/" ? "" : u.pathname;
    return `${host}${path}${u.search}`;
  } catch {
    return src;
  }
}

/* -------------------------------------------------------------------------- */
/*                              自定义 parser 调度                              */
/* -------------------------------------------------------------------------- */

/** 统一执行命中判定：兼容正则与函数两种写法 */
function testParser(test: LinkParser["test"], url: string): boolean {
  return typeof test === "function" ? test(url) : test.test(url);
}

/** 按顺序找出首个命中的 parser；无命中返回 undefined */
export function matchLinkParser(
  src: string,
  parsers?: LinkParser[],
): LinkParser | undefined {
  return parsers?.find((parser) => testParser(parser.test, src));
}

/* -------------------------------------------------------------------------- */
/*                                NodeView UI                                  */
/* -------------------------------------------------------------------------- */

function genLinkTagView(richTextEditorRef: React.RefObject<RichTextEditor>) {
  return function LinkTagSlotComponent(props: NodeViewProps) {
    const agenticConfig = useConfig();
    const prefixCls = agenticConfig.getPrefixCls("sender");

    const { node } = props;
    const src: string = node.attrs.src ?? "";
    const parserKey: string = node.attrs.parserKey ?? "";
    // linkTagConfig 支持 boolean | 配置对象，取值时归一化：true → 默认配置（无 parsers）
    const rawConfig = richTextEditorRef.current?.getProps()?.linkTagConfig;
    const parsers =
      typeof rawConfig === "object" ? rawConfig.parsers : undefined;
    // 优先按持久化的 parserKey 回溯；兜底再按 src 现场匹配，
    // 兼容旧内容（无 parserKey）或配置变更后重新命中的情况
    const parser =
      parsers?.find((item) => item.key === parserKey) ??
      matchLinkParser(src, parsers);
    const label = getLinkDisplay(src);

    function handleClick(e: React.MouseEvent) {
      e.preventDefault();
      e.stopPropagation();
      const safeUrl = resolveSafeHttpUrl(src);
      if (!safeUrl) {
        return;
      }
      window.open(safeUrl, "_blank", "noopener,noreferrer");
    }

    function handleMouseDown(e: React.MouseEvent) {
      // 阻止编辑器选区跳到节点内部，保证点击=跳转
      e.preventDefault();
    }

    // 命中自定义 parser 时，Tag 内容完全交给业务渲染；否则走默认 host+path 展示
    return (
      <NodeViewWrapper
        as="span"
        className={`${prefixCls}-rich-text-area-extension--link-tag-slot-wrapper`}
        contentEditable={false}
        data-drag-handle
      >
        {parser?.render ? (
          parser.render({ src })
        ) : (
          <Tooltip content={src} position="top" disabled={!src}>
            <span
              className={`${prefixCls}-rich-text-area-extension--link-tag-slot-inner`}
              onMouseDown={handleMouseDown}
              onClick={handleClick}
            >
              <IconLink
                className={`${prefixCls}-rich-text-area-extension--link-tag-slot-icon`}
              />
              <span
                className={`${prefixCls}-rich-text-area-extension--link-tag-slot-label`}
              >
                {label}
              </span>
            </span>
          </Tooltip>
        )}
      </NodeViewWrapper>
    );
  };
}

/* -------------------------------------------------------------------------- */
/*                                Tiptap Node                                  */
/* -------------------------------------------------------------------------- */

/**
 * 链接标签扩展。粘贴 / 输入 URL 时折叠成 LinkTag 节点。
 *
 * 通过 `richTextEditorRef` 读取实时的 `linkTagConfig`：
 * - 未配置 `linkTagConfig` 时完全不介入，URL 保持纯文本（与 LongText 一致，传入即启用）；
 * - 配置存在时命中某个 parser 则记录其 `key` 并交由该 parser 自定义展示，否则走默认 host+path 展示。
 */
export function genLinkTagSlot(
  richTextEditorRef: React.RefObject<RichTextEditor>,
) {
  // linkTagConfig 支持 boolean | 配置对象：false/undefined → 关闭；true → 默认配置；对象 → 定制
  const getConfig = (): linkTagConfig | undefined => {
    const raw = richTextEditorRef.current?.getProps()?.linkTagConfig;
    if (!raw) {
      return undefined;
    }
    return raw === true ? {} : raw;
  };

  return Node.create({
    name: ERichTextType.LinkTag,
    inline: true,
    group: "inline",
    atom: true,
    selectable: false,
    draggable: false,

    addAttributes() {
      return {
        src: {
          default: "",
          parseHTML: (element: HTMLElement) =>
            (element as HTMLElement).getAttribute("data-src"),
          renderHTML: (attributes: Record<string, any>) => ({
            "data-src": attributes.src,
          }),
        },
        parserKey: {
          default: "",
          parseHTML: (element: HTMLElement) =>
            element.getAttribute("data-parser-key") ?? "",
          renderHTML: (attributes: Record<string, any>) =>
            attributes.parserKey
              ? { "data-parser-key": attributes.parserKey }
              : {},
        },
        extra: getExtraAttribute(),
        isCustomSlot: getCustomSlotAttribute(),
      };
    },

    parseHTML() {
      return [{ tag: "linkTag-slot" }];
    },

    renderHTML({ HTMLAttributes: htmlAttributes }) {
      return ["linkTag-slot", mergeAttributes(htmlAttributes)];
    },

    addNodeView() {
      return ReactNodeViewRenderer(genLinkTagView(richTextEditorRef));
    },

    addInputRules() {
      const type = this.type;
      return [
        // 不使用 nodeInputRule：其内部 `getAttributes() || {}` 会把返回的 false
        // 当作空 attrs 建节点，导致未启用时仍生成空 link tag。改为自定义 InputRule，
        // 无配置时 return（不改动 tr）即中止，保持纯文本，行为与 addPasteRules 一致。
        new InputRule({
          find: URL_INPUT_REGEX,
          handler: ({ state, range, match }) => {
            const config = getConfig();
            // 未配置 linkTagConfig 时不启用折叠，保持纯文本
            if (!config) {
              return null;
            }
            const src = sanitizeUrl(match[1] ?? "");
            if (!src) {
              return null;
            }
            const attributes = {
              src,
              parserKey: matchLinkParser(src, config.parsers)?.key ?? "",
            };

            // 复刻 nodeInputRule 的替换逻辑：保留尾随空白，仅折叠 URL 主体
            const { tr } = state;
            const start = range.from;
            let end = range.to;
            const offset = match[0].lastIndexOf(match[1]);
            let matchStart = start + offset;
            if (matchStart > end) {
              matchStart = end;
            } else {
              end = matchStart + match[1].length;
            }
            const lastChar = match[0][match[0].length - 1];
            tr.insertText(lastChar, start + match[0].length - 1);
            tr.replaceWith(matchStart, end, type.create(attributes));
            tr.scrollIntoView();
          },
        }),
      ];
    },

    addPasteRules() {
      return [
        nodePasteRule({
          find: URL_PASTE_REGEX,
          type: this.type,
          getAttributes: (match) => {
            const config = getConfig();
            // 未配置 linkTagConfig 时不启用折叠，保持纯文本
            if (!config) {
              return false;
            }
            const src = sanitizeUrl(match[0] ?? "");
            if (!src) {
              return false;
            }
            return {
              src,
              parserKey: matchLinkParser(src, config.parsers)?.key ?? "",
            };
          },
        }),
      ];
    },
  });
}

export default genLinkTagSlot;
