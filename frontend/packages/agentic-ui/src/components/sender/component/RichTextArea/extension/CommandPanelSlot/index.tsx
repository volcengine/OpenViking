/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import type React from "react";

import { Extension } from "@tiptap/core";
import { ReactRenderer } from "@tiptap/react";
import Suggestion, {
  type SuggestionKeyDownProps,
  type SuggestionProps,
} from "@tiptap/suggestion";
import { isEmpty } from "lodash-es";

import { pluginKey } from "../../const";
import { positionEditorPopup } from "../../popup-position";
import type RichTextEditor from "../../editor";
import type {
  commandPanelConfig,
  commandPanelGroup,
  commandPanelItem,
} from "../../interface";
import CommandPanelList, {
  type CommandPanelListRef,
  normalizeGroups,
} from "./CommandPanelList";
import { createSuggestionOutsideDismiss } from "../suggestion-outside-dismiss";

/* -------------------------------------------------------------------------- */
/*                                positioning                                  */
/* -------------------------------------------------------------------------- */

function placeAbove(
  panel: HTMLElement,
  rect: DOMRect,
  gap: number,
  matchAnchorWidth = false,
) {
  requestAnimationFrame(() => {
    positionEditorPopup(panel, rect, gap, matchAnchorWidth);
  });
}

/** 锚定到 Sender 容器（或自定义元素）上方，与容器同宽 */
function positionToAnchor(
  panel: HTMLElement,
  anchor: HTMLElement,
  gap: number,
) {
  const rect = anchor.getBoundingClientRect();
  placeAbove(panel, rect, gap, true);
}

/** 缺省锚点：回退到光标位置 */
function positionToCaret(
  panel: HTMLElement,
  clientRect: (() => DOMRect | null) | null | undefined,
  gap: number,
) {
  const rect = clientRect?.();
  if (!rect) {
    return;
  }
  placeAbove(panel, rect, gap);
}

/* -------------------------------------------------------------------------- */
/*                             suggestion factory                             */
/* -------------------------------------------------------------------------- */

function getCommandPanelSuggestion(
  richTextEditorRef: React.RefObject<RichTextEditor>,
  getPopupContainer: () => HTMLElement = () => document.body,
) {
  const getConfig = () =>
    richTextEditorRef.current?.getProps()?.commandPanelConfig ?? null;

  const initialConfig = getConfig();
  if (!initialConfig || isEmpty(initialConfig)) {
    return null;
  }

  return {
    char: initialConfig.char ?? "/",
    pluginKey: pluginKey.commandPanelSuggestionPluginKey,
    allowedPrefixes: null,
    items: () => {
      // 过滤交由 CommandPanelList 内部完成，这里返回归一化分组即可
      const config = getConfig();
      return config ? (normalizeGroups(config.option) as any) : [];
    },
    command: ({ editor, range, props }: any) => {
      const { item, group } = props as {
        item: commandPanelItem;
        group?: commandPanelGroup;
      };
      getConfig()?.onSelect?.(item, { editor, range, group });
    },
    render: () => {
      let component: ReactRenderer<CommandPanelListRef> | null = null;
      let disposeOutsideDismiss: (() => void) | null = null;

      const place = (props: SuggestionProps<any>) => {
        const config = getConfig();
        const gap = config?.gap ?? 8;
        requestAnimationFrame(() => {
          if (!component) {
            return;
          }
          const el = component.element as HTMLElement;
          const anchor = config?.getAnchorElement?.(props.editor) ?? null;
          if (anchor) {
            positionToAnchor(el, anchor, gap);
          } else {
            positionToCaret(el, props.clientRect, gap);
          }
        });
      };

      const toListProps = (props: SuggestionProps<any>) => {
        const config = getConfig() as commandPanelConfig;
        return {
          option: config.option,
          query: props.query,
          filter: config.filter,
          onSelect: (item: commandPanelItem, group?: commandPanelGroup) =>
            props.command({ item, group } as any),
          renderItem: config.renderItem,
          renderGroupTitle: config.renderGroupTitle,
          renderEmpty: config.renderEmpty,
          className: config.className,
          // 默认搜不到即整块隐藏；业务可开启空态以配合 renderEmpty
          showEmptyState: config.showEmptyState ?? false,
        };
      };

      const destroy = () => {
        disposeOutsideDismiss?.();
        disposeOutsideDismiss = null;
        if (!component) {
          return;
        }
        component.element.remove();
        component.destroy();
        component = null;
      };

      return {
        onStart: (props: SuggestionProps<any>) => {
          component = new ReactRenderer(CommandPanelList, {
            props: toListProps(props),
            editor: props.editor,
          });
          const el = component.element as HTMLElement;
          el.style.position = "absolute";
          el.style.zIndex = "9999";
          getPopupContainer().appendChild(el);
          // 点击浮层与编辑器之外自动关闭，复用官方 exitSuggestion
          disposeOutsideDismiss = createSuggestionOutsideDismiss({
            panel: el,
            view: props.editor.view,
            pluginKey: pluginKey.commandPanelSuggestionPluginKey,
          });
          place(props);
        },
        onUpdate: (props: SuggestionProps<any>) => {
          component?.updateProps(toListProps(props));
          place(props);
        },
        onKeyDown: (props: SuggestionKeyDownProps) =>
          component?.ref?.onKeyDown?.(props.event) ?? false,
        onExit: destroy,
      };
    },
  };
}

export function genCommandPanelSlot(
  richTextEditorRef: React.RefObject<RichTextEditor>,
  getPopupContainer: () => HTMLElement = () => document.body,
) {
  return Extension.create({
    name: "commandPanelSlot",
    addProseMirrorPlugins() {
      const suggestion = getCommandPanelSuggestion(
        richTextEditorRef,
        getPopupContainer,
      );
      if (!suggestion) {
        return [];
      }
      return [Suggestion({ editor: this.editor, ...(suggestion as any) })];
    },
  });
}

export default genCommandPanelSlot;
