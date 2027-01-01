/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import {
  BulletList,
  ListItem,
  ListKeymap,
  OrderedList,
} from "@tiptap/extension-list";
import type { Editor } from "@tiptap/react";
import type { EditorView } from "@tiptap/pm/view";

import {
  ERichTextType,
  type RichTextValue,
} from "../../../../../rich-text-block/rich-text";

/* -------------------------------------------------------------------------- */
/*                                   类名常量                                   */
/* -------------------------------------------------------------------------- */

const BULLET_LIST_TYPE = "bulletList";
const ORDERED_LIST_TYPE = "orderedList";
const LIST_ITEM_TYPE = "listItem";

/* -------------------------------------------------------------------------- */
/*                                  扩展集合                                    */
/* -------------------------------------------------------------------------- */

/**
 * Codex 风格列表能力所需的官方扩展集合（无序 / 有序 / 列表项 / 列表键位）。
 * 解析、Markdown 输入规则、Tab/Shift-Tab 缩进等均沿用官方实现。
 * 编辑区类名由 EditorProps 的节点装饰提供。
 */
export function createListFormatExtensions() {
  return [BulletList, OrderedList, ListItem, ListKeymap];
}

/* -------------------------------------------------------------------------- */
/*                                取值序列化                                    */
/* -------------------------------------------------------------------------- */

type ListJsonNode = {
  type?: string;
  attrs?: { start?: number | string };
  content?: ListJsonNode[];
};

function isListJsonNode(node: ListJsonNode) {
  return node.type === BULLET_LIST_TYPE || node.type === ORDERED_LIST_TYPE;
}

function appendListText(output: RichTextValue[], text: string) {
  const previous = output[output.length - 1];
  if (previous?.type === ERichTextType.TEXT && previous.text) {
    previous.text += text;
    return;
  }
  output.push({ type: ERichTextType.TEXT, text });
}

/**
 * 将列表节点拍平为 Sender 现有的 text / hardBreak 数据结构：
 * 编辑区使用真实列表节点，对外取值仍输出 Markdown marker（- / 1.），
 * 保证发送值不因引入富文本列表而改变结构。
 */
function flattenList(
  listNode: ListJsonNode,
  indent: string,
  traverse: (node: ListJsonNode) => void,
  output: RichTextValue[],
) {
  const ordered = listNode.type === ORDERED_LIST_TYPE;
  const start = Number(listNode.attrs?.start ?? 1);

  listNode.content?.forEach((listItem, itemIndex) => {
    if (itemIndex > 0) {
      output.push({ type: ERichTextType.HARD_BREAK });
    }

    const marker = ordered ? `${start + itemIndex}. ` : "- ";
    const contentIndent = indent + " ".repeat(marker.length);
    appendListText(output, indent + marker);

    listItem.content?.forEach((child, childIndex) => {
      if (isListJsonNode(child)) {
        output.push({ type: ERichTextType.HARD_BREAK });
        flattenList(child, contentIndent, traverse, output);
        return;
      }

      if (childIndex > 0) {
        output.push({ type: ERichTextType.HARD_BREAK });
        appendListText(output, contentIndent);
      }
      traverse(child);
    });
  });
}

type Transformer = (
  obj: any,
  traverse: (obj: any) => void,
  output: RichTextValue[],
) => void;

/**
 * 供 RichTextEditor 合并进 transformerJson2Value：把 bulletList / orderedList
 * 两种节点交给 flattenList 处理，与其它节点类型的转换器保持同一套契约。
 */
export const listTransformers: Record<string, Transformer> = {
  [BULLET_LIST_TYPE]: (obj, traverse, output) =>
    flattenList(obj, "", traverse, output),
  [ORDERED_LIST_TYPE]: (obj, traverse, output) =>
    flattenList(obj, "", traverse, output),
};

/* -------------------------------------------------------------------------- */
/*                                键盘交互                                      */
/* -------------------------------------------------------------------------- */

/** 选区是否落在某个列表项内 */
function isSelectionInListItem(view: EditorView) {
  const { $from } = view.state.selection;
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    if ($from.node(depth).type.name === LIST_ITEM_TYPE) {
      return true;
    }
  }
  return false;
}

/**
 * 光标是否位于某个列表项的最前端（空选区、块首、且当前文本块是该列表项的
 * 第一个子节点）。用于「项首 Backspace 退出列表」的判定。
 */
function isAtListItemStart(view: EditorView) {
  const { $from, empty } = view.state.selection;
  if (!empty || $from.parentOffset !== 0) {
    return false;
  }
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    if ($from.node(depth).type.name === LIST_ITEM_TYPE) {
      return $from.index(depth) === 0;
    }
  }
  return false;
}

/**
 * 列表项首 Backspace：让当前项脱离列表变回普通段落（liftListItem），覆盖官方
 * 默认的 joinItemBackward（合并到上一项），与「删除即退出列表」的预期一致。
 * @returns 是否命中并处理（未命中返回 false，交回默认删除逻辑）
 */
export function handleListBackspace(view: EditorView, editor: Editor): boolean {
  if (!isAtListItemStart(view)) {
    return false;
  }
  return editor.commands.liftListItem(LIST_ITEM_TYPE);
}

/**
 * 列表内 Shift+Enter：有内容时新增一个列表项；空项时退出列表
 * （splitListItem 在空项返回 false，自动回退到 liftListItem）。
 * @returns 是否命中并处理（不在列表内返回 false）
 */
export function handleListShiftEnter(
  view: EditorView,
  editor: Editor,
): boolean {
  if (!isSelectionInListItem(view)) {
    return false;
  }
  return editor.commands.first(({ commands }) => [
    () => commands.splitListItem(LIST_ITEM_TYPE),
    () => commands.liftListItem(LIST_ITEM_TYPE),
  ]);
}
