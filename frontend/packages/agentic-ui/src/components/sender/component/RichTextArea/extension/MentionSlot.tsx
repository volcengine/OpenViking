/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
/** biome-ignore-all lint/correctness/useExhaustiveDependencies: richTextEditorRef is mutable by design */
"use client";

import { useConfig } from "../../../../config-provider";
/* eslint-disable @typescript-eslint/no-explicit-any */
import type React from "react";
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";

import Mention, { type MentionNodeAttrs } from "@tiptap/extension-mention";
import { ReactRenderer } from "@tiptap/react";
import type {
  SuggestionKeyDownProps,
  SuggestionOptions,
  SuggestionProps,
} from "@tiptap/suggestion";
import classNames from "clsx";

import type { mentionConfig, mentionItem } from "../interface";

import { pluginKey } from "../const";
import { positionEditorPopup } from "../popup-position";
import type RichTextEditor from "../editor";
import { isEmpty } from "lodash-es";
import MediaIcon from "../../../../rich-text-block/component/MediaIcon";
import { createSuggestionOutsideDismiss } from "./suggestion-outside-dismiss";

type MentionListProps = {
  editor: SuggestionProps["editor"];
  items: mentionItem[];
  command: (item: mentionItem) => void;
  query: string;
  renderItem?: mentionConfig["renderItem"];
  render?: mentionConfig["render"];
};

type MentionListRef = {
  onKeyDown: (
    props: SuggestionKeyDownProps & { exitCb: () => void },
  ) => boolean;
};

function updatePosition(
  clientRect: (() => DOMRect | null) | null | undefined,
  element: HTMLElement,
) {
  if (!clientRect) {
    return;
  }

  const rect = clientRect();
  if (!rect) {
    return;
  }

  positionEditorPopup(element, rect, 6);
}

export const MentionList = forwardRef<MentionListRef, MentionListProps>(
  (props, ref) => {
    const agenticConfig = useConfig();
    const prefixCls = agenticConfig.getPrefixCls("sender");

    const { editor, items, command, query, renderItem, render } = props;
    const [activeIndex, setActiveIndex] = useState(0);
    const listRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
      setActiveIndex(0);
    }, [query, items]);

    useEffect(() => {
      const item = listRef.current?.children[activeIndex] as HTMLElement;
      item?.scrollIntoView({ block: "nearest" });
    }, [activeIndex]);

    const selectIndex = (index: number) => {
      const item = items[index];
      if (!item) {
        return;
      }
      command(item);
    };

    useImperativeHandle(ref, () => ({
      onKeyDown: ({ event, exitCb }) => {
        if (event.key === "Escape") {
          exitCb();
          return true;
        }

        if (items.length === 0) {
          return false;
        }

        if (event.key === "ArrowDown") {
          setActiveIndex((prev) => (prev + 1) % items.length);
          return true;
        }

        if (event.key === "ArrowUp") {
          setActiveIndex((prev) => (prev + items.length - 1) % items.length);
          return true;
        }

        if (event.key === "Enter") {
          selectIndex(activeIndex);
          return true;
        }

        return false;
      },
    }));

    function renderListItem(item: mentionItem, index: number) {
      const commonProps = {
        onMouseDown: (e: React.MouseEvent) => {
          e.preventDefault();
          e.stopPropagation();
          selectIndex(index);
        },
        onMouseEnter: (e: React.MouseEvent) => {
          e.preventDefault();
          e.stopPropagation();
          setActiveIndex(index);
        },
        key: item.value ?? item.label,
        index,
        className: classNames(
          `${prefixCls}-rich-text-area-extension--mention-list-item`,
          {
            [`${prefixCls}-rich-text-area-extension--active`]:
              index === activeIndex,
          },
        ),
      };
      if (renderItem) {
        return renderItem(item, commonProps);
      }

      const { key, ...restProps } = commonProps;
      return (
        <div key={key} {...restProps}>
          <MediaIcon
            type={item.tagType}
            src={item.src}
            className={`${prefixCls}-rich-text-area-extension--icon`}
          />
          <div className={`${prefixCls}-rich-text-area-extension--label`}>
            {item.label}
          </div>
        </div>
      );
    }

    const hasItems = items.length > 0;
    if (render) {
      return render({ editor, query, command, items });
    }

    if (!hasItems) {
      return null;
    }

    return (
      <div
        ref={listRef}
        className={`${prefixCls}-rich-text-area-extension--mention-list`}
      >
        {items.map((item, index) => renderListItem(item, index))}
      </div>
    );
  },
);

MentionList.displayName = "MentionList";

const suggestDefaultMap = {
  mentionConfig: {
    char: "@",
    pluginKey: pluginKey.mentionSuggestionPluginKey,
  },
  slashCommandConfig: {
    char: "/",
    pluginKey: pluginKey.slashCommandSuggestionPluginKey,
  },
};

export function getSuggestion(
  richTextEditorRef: React.RefObject<RichTextEditor>,
  suggestionType: "mentionConfig" | "slashCommandConfig" = "mentionConfig",
  getPopupContainer: () => HTMLElement = () => document.body,
) {
  function getSuggestConfig() {
    const config =
      richTextEditorRef?.current?.getProps()?.[suggestionType] ?? null;
    if (!config) {
      return {} as mentionConfig;
    }

    return config;
  }
  const config = getSuggestConfig();
  if (!config || isEmpty(config)) {
    return {};
  }
  const { char } = config;
  const defaultConfig = suggestDefaultMap[suggestionType];

  const suggestion: Omit<SuggestionOptions<any, MentionNodeAttrs>, "editor"> = {
    char: char ?? defaultConfig.char,
    pluginKey: defaultConfig.pluginKey,
    allowedPrefixes: null,
    shouldShow: (props) => getSuggestConfig().shouldShow?.(props) ?? true,
    items: ({ query }: { query: string }) => {
      const suggestConfig = getSuggestConfig();
      const { option } = suggestConfig;
      if (!option) {
        return [];
      }
      const q = query.trim().toLowerCase();
      if (!q) {
        return option ?? [];
      }

      return (
        option?.filter(
          (item) =>
            item.label.toLowerCase().includes(q) ||
            item.value?.toLowerCase().includes(q),
        ) ?? []
      );
    },
    command: ({ editor, range, props }: any) => {
      const item = props as mentionItem;
      const { onSelect } = getSuggestConfig();

      if (onSelect) {
        onSelect?.(item, {
          editor,
          range,
        });
      }
    },
    render: () => {
      let component: ReactRenderer | null = null;
      let disposeOutsideDismiss: (() => void) | null = null;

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

      function updateComponentPosition(
        props: SuggestionProps<any, MentionNodeAttrs>,
      ) {
        const { clientRect } = props;
        requestAnimationFrame(() => {
          if (!component || !clientRect) {
            return;
          }
          updatePosition(props.clientRect, component.element);
        });
      }

      return {
        onStart: (props) => {
          const { renderItem, render } = getSuggestConfig();
          component = new ReactRenderer(MentionList, {
            props: {
              ...props,
              renderItem,
              render,
            },
            editor: props.editor,
          });
          if (!props.clientRect) {
            return;
          }

          component.element.style.position = "absolute";
          component.element.style.zIndex = "9999";
          getPopupContainer().appendChild(component.element);

          // 点击浮层与编辑器之外自动关闭，复用官方 exitSuggestion
          disposeOutsideDismiss = createSuggestionOutsideDismiss({
            panel: component.element as HTMLElement,
            view: props.editor.view,
            pluginKey: defaultConfig.pluginKey,
          });

          updateComponentPosition(props);
        },

        onUpdate: (props) => {
          component?.updateProps(props);
          updateComponentPosition(props);
        },

        onKeyDown: (props) => {
          const ref = component?.ref as MentionListRef | undefined;
          return ref?.onKeyDown?.({ ...props, exitCb: destroy }) ?? false;
        },

        onExit: () => {
          destroy();
        },
      };
    },
  };

  return suggestion;
}

export function genMentionSlot(
  richTextEditorRef: React.RefObject<RichTextEditor>,
  getPopupContainer: () => HTMLElement = () => document.body,
) {
  return Mention.configure({
    // HTMLAttributes: {
    //   class: 'mention',
    // },
    get suggestions() {
      const mentionSuggestion = getSuggestion(
        richTextEditorRef,
        "mentionConfig",
        getPopupContainer,
      );
      const slashCommandSuggestion = getSuggestion(
        richTextEditorRef,
        "slashCommandConfig",
        getPopupContainer,
      );
      const suggests = [mentionSuggestion, slashCommandSuggestion].filter(
        (x) => !isEmpty(x),
      );

      return suggests;
    },
  });
}
