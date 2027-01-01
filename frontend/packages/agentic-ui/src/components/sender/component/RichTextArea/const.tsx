/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { PluginKey } from "@tiptap/pm/state";

export const pluginKey = {
  mentionSuggestionPluginKey: new PluginKey(
    "ark-material-rich-text-area-mention-suggestion",
  ),
  slashCommandSuggestionPluginKey: new PluginKey(
    "ark-material-rich-text-area-slash-command-suggestion",
  ),
  commandPanelSuggestionPluginKey: new PluginKey(
    "ark-material-rich-text-area-command-panel-suggestion",
  ),
};

export function getDraggableElement(targetNode: any) {
  let el = targetNode;
  while (el && el !== document.body) {
    if (el?.dataset?.dragHandle) {
      break;
    }
    el = el.parentNode;
  }

  return el;
}
