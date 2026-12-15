/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type React from "react";

const replaceNodeForCopy = (node: Node) => {
  if (node.nodeType === Node.TEXT_NODE) {
    return;
  }

  if (node instanceof Element) {
    if (node.hasAttribute("data-copy-text")) {
      node.textContent = node.getAttribute("data-copy-text") ?? "";
      return;
    }

    if (node.tagName.toLowerCase() === "br") {
      node.replaceWith(document.createTextNode("\n"));
      return;
    }
  }

  Array.from(node.childNodes).forEach(replaceNodeForCopy);
};

const serializeFragment = (fragment: DocumentFragment) => {
  const container = document.createElement("div");
  container.append(fragment.cloneNode(true));
  return container.innerHTML;
};

export const enhanceCopyEvent = (event: React.ClipboardEvent<HTMLElement>) => {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) {
    return;
  }

  const fragment = selection.getRangeAt(0).cloneContents();
  replaceNodeForCopy(fragment);

  event.preventDefault();
  event.clipboardData.setData("text/plain", fragment.textContent ?? "");
  event.clipboardData.setData("text/html", serializeFragment(fragment));
};
