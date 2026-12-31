/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type {
  DOMAnchor,
  FileViewerAnnotation,
  FileViewerSelection,
  ResolvedTheme,
} from "../../core/types";
import {
  DEFAULT_ANNOTATION_THEME,
  type AnnotationTheme,
  getAnnotationFillColor,
} from "../../shared/annotationTheme";

export const HTML_BRIDGE_CHANNEL = "agentic-file-viewer-html-bridge";

export interface HtmlBridgeConfig {
  annotationTheme?: AnnotationTheme;
  annotations: readonly FileViewerAnnotation[];
  enableSelection: boolean;
  nonce: string;
  token: string;
}

const HTML_PREVIEW_THEME_STYLE_ID = "agentic-file-viewer-html-theme";

export interface HtmlBridgeSelectionPayload {
  contentHash: string;
  contextAfter: string;
  contextBefore: string;
  endOffset: number;
  node: {
    id?: string;
    tagName: string;
    text: string;
  };
  rects: Array<{
    height: number;
    width: number;
    x: number;
    y: number;
  }>;
  startOffset: number;
  text: string;
  xpath: string;
}

interface HtmlBridgeMessage {
  channel: typeof HTML_BRIDGE_CHANNEL;
  payload?: HtmlBridgeSelectionPayload;
  token: string;
  type: "ready" | "selection";
}

export const createBridgeSecret = () => {
  if (!globalThis.crypto?.getRandomValues) {
    throw new Error("Secure random values are unavailable");
  }
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join(
    "",
  );
};

export const isTrustedHtmlBridgeMessage = (
  event: MessageEvent,
  iframe: HTMLIFrameElement,
  token: string,
): event is MessageEvent<HtmlBridgeMessage> => {
  const data = event.data as Partial<HtmlBridgeMessage> | null;
  return (
    event.source === iframe.contentWindow &&
    data?.channel === HTML_BRIDGE_CHANNEL &&
    data.token === token &&
    (data.type === "ready" || data.type === "selection")
  );
};

export const toHtmlBridgeSelection = (
  payload: HtmlBridgeSelectionPayload,
): FileViewerSelection => ({
  anchor: {
    rects: payload.rects.map((rect) => DOMRectReadOnly.fromRect(rect)),
  },
  fileType: "html",
  payload: {
    anchor: {
      contextAfter: payload.contextAfter,
      contextBefore: payload.contextBefore,
      endOffset: payload.endOffset,
      startOffset: payload.startOffset,
      xpath: payload.xpath,
    } satisfies DOMAnchor,
    contentHash: payload.contentHash,
    node: payload.node,
    text: payload.text,
    type: "preview",
  },
  viewMode: "preview",
});

export const serializeHtmlBridgeAnnotations = (
  annotations: readonly FileViewerAnnotation[],
  theme: AnnotationTheme = DEFAULT_ANNOTATION_THEME,
) =>
  annotations.map((annotation) => ({
    anchor: annotation.anchor,
    color: getAnnotationFillColor(annotation.color, theme),
    id: annotation.id,
  }));

export const createHtmlBridgeScript = (config: HtmlBridgeConfig) => {
  const initialAnnotations = JSON.stringify(
    serializeHtmlBridgeAnnotations(
      config.annotations,
      config.annotationTheme ?? DEFAULT_ANNOTATION_THEME,
    ),
  ).replaceAll("<", "\\u003c");
  const defaultFillColor = JSON.stringify(
    getAnnotationFillColor(
      undefined,
      config.annotationTheme ?? DEFAULT_ANNOTATION_THEME,
    ),
  );
  const channel = JSON.stringify(HTML_BRIDGE_CHANNEL);
  const token = JSON.stringify(config.token);
  return `(() => {
  "use strict";
  const channel = ${channel};
  const token = ${token};
  const enableSelection = ${config.enableSelection ? "true" : "false"};
  const highlightNames = [];
  const safeColor = (value) =>
    typeof value === "string" &&
    !/[;{}]/.test(value) &&
    CSS.supports("color", value)
      ? value
      : ${defaultFillColor};
  const indexText = (root) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const entries = [];
    let text = "";
    let node = walker.nextNode();
    while (node) {
      const start = text.length;
      text += node.data;
      entries.push({ node, start, end: text.length });
      node = walker.nextNode();
    }
    return { entries, text };
  };
  const rangeAt = (root, start, end) => {
    const index = indexText(root);
    const first = index.entries.find((entry) => start >= entry.start && start < entry.end);
    const last = index.entries.find((entry) => end > entry.start && end <= entry.end);
    if (!first || !last || end <= start) return null;
    const range = document.createRange();
    range.setStart(first.node, start - first.start);
    range.setEnd(last.node, end - last.start);
    return range;
  };
  const xpath = (root, element) => {
    if (element === root) return ".";
    const parts = [];
    let current = element;
    while (current && current !== root) {
      const siblings = current.parentElement
        ? Array.from(current.parentElement.children).filter((item) => item.tagName === current.tagName)
        : [];
      parts.unshift(current.tagName.toLowerCase() + "[" + Math.max(1, siblings.indexOf(current) + 1) + "]");
      current = current.parentElement;
    }
    return current === root ? "./" + parts.join("/") : ".";
  };
  const resolveAnchor = (anchor) => {
    try {
      const node = document.evaluate(anchor.xpath, document.body, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
      if (node instanceof HTMLElement) {
        const range = rangeAt(node, anchor.startOffset, anchor.endOffset);
        if (range) return range;
      }
    } catch {}
    const index = indexText(document.body);
    const length = Math.max(1, anchor.endOffset - anchor.startOffset);
    const beforeAt = anchor.contextBefore ? index.text.indexOf(anchor.contextBefore) : -1;
    const start = beforeAt >= 0
      ? beforeAt + anchor.contextBefore.length
      : anchor.contextAfter
        ? Math.max(0, index.text.indexOf(anchor.contextAfter) - length)
        : -1;
    if (start < 0) return null;
    const afterAt = anchor.contextAfter ? index.text.indexOf(anchor.contextAfter, start) : -1;
    return rangeAt(document.body, start, afterAt >= start ? afterAt : start + length);
  };
  const draw = (annotations) => {
    if (!CSS.highlights || typeof Highlight === "undefined") return;
    highlightNames.splice(0).forEach((name) => CSS.highlights.delete(name));
    const rules = [];
    annotations.forEach((annotation, index) => {
      const range = resolveAnchor(annotation.anchor);
      if (!range) return;
      const name = "agentic-file-viewer-html-annotation-" + index;
      CSS.highlights.set(name, new Highlight(range));
      highlightNames.push(name);
      rules.push("::highlight(" + name + ") { background:" + safeColor(annotation.color) + ";color:inherit;}");
    });
    document.getElementById("agentic-file-viewer-bridge-style").textContent = rules.join("\\n");
  };
  const hash = (value) => {
    let result = 2166136261;
    for (let index = 0; index < value.length; index += 1) {
      result ^= value.charCodeAt(index);
      result = Math.imul(result, 16777619);
    }
    return (result >>> 0).toString(16).padStart(8, "0");
  };
  const emitSelection = () => {
    const selection = document.getSelection();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
      parent.postMessage({ channel, token, type: "selection", payload: null }, "*");
      return;
    }
    const range = selection.getRangeAt(0);
    if (!document.body.contains(range.commonAncestorContainer)) return;
    const container = range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE
      ? range.commonAncestorContainer
      : range.commonAncestorContainer.parentElement;
    const local = indexText(container);
    const beforeRange = document.createRange();
    beforeRange.selectNodeContents(container);
    beforeRange.setEnd(range.startContainer, range.startOffset);
    const startOffset = beforeRange.toString().length;
    const selectedText = selection.toString();
    const allText = document.body.innerText;
    const bodyIndex = indexText(document.body);
    const prefix = document.createRange();
    prefix.selectNodeContents(document.body);
    prefix.setEnd(range.startContainer, range.startOffset);
    const globalStart = prefix.toString().length;
    const payload = {
      contentHash: hash(allText),
      contextAfter: bodyIndex.text.slice(globalStart + selectedText.length, globalStart + selectedText.length + 32),
      contextBefore: bodyIndex.text.slice(Math.max(0, globalStart - 32), globalStart),
      endOffset: startOffset + selectedText.length,
      node: {
        id: container.id || undefined,
        tagName: container.tagName.toLowerCase(),
        text: local.text.slice(0, 160),
      },
      rects: Array.from(range.getClientRects(), (rect) => ({
        height: rect.height,
        width: rect.width,
        x: rect.x,
        y: rect.y,
      })),
      startOffset,
      text: selectedText,
      xpath: xpath(document.body, container),
    };
    parent.postMessage({ channel, token, type: "selection", payload }, "*");
  };
  addEventListener("message", (event) => {
    const data = event.data;
    if (event.source !== parent || !data || data.channel !== channel || data.token !== token) return;
    if (data.type === "annotations:set" && Array.isArray(data.annotations)) draw(data.annotations);
  });
  if (enableSelection) document.addEventListener("selectionchange", emitSelection);
  draw(${initialAnnotations});
  parent.postMessage({ channel, token, type: "ready" }, "*");
})();`;
};

export const createHtmlBridgeDocument = (
  sanitizedHtml: string,
  config?: HtmlBridgeConfig,
  theme: ResolvedTheme = "light",
) => {
  const scriptPolicy = config
    ? `script-src 'nonce-${config.nonce}'`
    : "script-src 'none'";
  const csp = `default-src 'none'; img-src data: blob: https: http:; style-src 'unsafe-inline' https: http:; font-src data: https: http:; media-src blob: https: http:; ${scriptPolicy}; object-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'`;
  const metaMarkup = `<meta http-equiv="Content-Security-Policy" content="${csp}">`;
  const colorScheme = theme === "dark" ? "dark light" : "light dark";
  const themeMarkup = `<style id="${HTML_PREVIEW_THEME_STYLE_ID}">:where(html){color-scheme:${colorScheme};}</style>`;
  const bridgeMarkup = config
    ? `<style id="agentic-file-viewer-bridge-style"></style><script nonce="${config.nonce}">${createHtmlBridgeScript(config)}</script>`
    : "";
  let document: Document;
  try {
    document = new DOMParser().parseFromString(sanitizedHtml, "text/html");
  } catch {
    const withHead = /<head[\s>]/i.test(sanitizedHtml)
      ? sanitizedHtml.replace(
          /<head(\s[^>]*)?>/i,
          (head) => `${head}${metaMarkup}${themeMarkup}`,
        )
      : `<!doctype html><html><head>${metaMarkup}${themeMarkup}</head><body>${sanitizedHtml}</body></html>`;
    if (!bridgeMarkup) return withHead;
    return /<\/body>/i.test(withHead)
      ? withHead.replace(/<\/body>/i, `${bridgeMarkup}</body>`)
      : `${withHead}${bridgeMarkup}`;
  }
  document
    .querySelectorAll('meta[http-equiv="Content-Security-Policy"]')
    .forEach((element) => element.remove());
  const meta = document.createElement("meta");
  meta.httpEquiv = "Content-Security-Policy";
  meta.content = csp;
  document.head.prepend(meta);
  const themeStyle = document.createElement("style");
  themeStyle.id = HTML_PREVIEW_THEME_STYLE_ID;
  themeStyle.textContent = `:where(html){color-scheme:${colorScheme};}`;
  meta.after(themeStyle);
  if (config) {
    const style = document.createElement("style");
    style.id = "agentic-file-viewer-bridge-style";
    document.head.append(style);
    const script = document.createElement("script");
    script.setAttribute("nonce", config.nonce);
    script.textContent = createHtmlBridgeScript(config);
    document.body.append(script);
  }
  return `<!doctype html>${document.documentElement.outerHTML}`;
};
