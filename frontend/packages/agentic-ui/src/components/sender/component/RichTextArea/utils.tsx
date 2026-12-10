/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { type EditorState, type Transaction, Plugin } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";

import type {
  ERichTextType,
  RichTextValue,
} from "../../../rich-text-block/rich-text";

export const strings = {
  ZERO_WIDTH_CHAR: "\uFEFF",
  SEND_HOTKEY: {
    ENTER: "Enter" as const,
    SHIFT_ENTER: "shift+enter" as const,
  },
};

export function findTypeRichTextValue(
  value: RichTextValue[],
  type: ERichTextType,
) {
  return value.find((x) => x.type === type);
}
export function removeZeroWidthChar($from: any, tr: Transaction) {
  // Handling zero-width characters before and after pasting
  // Check the previous node of the cursor
  if (
    $from.nodeBefore?.isText &&
    $from.nodeBefore.text === strings.ZERO_WIDTH_CHAR
  ) {
    tr = tr.delete($from.pos - $from.nodeBefore.nodeSize, $from.pos);
    return true;
  }
  // Check the node after the cursor
  if (
    $from.nodeAfter?.isText &&
    $from.nodeAfter.text === strings.ZERO_WIDTH_CHAR
  ) {
    tr = tr.delete($from.pos, $from.pos + $from.nodeAfter.nodeSize);
    return true;
  }
  return false;
}
export function removeZeroWidthCharForComposition($from: any, tr: Transaction) {
  // 检查光标左侧的 text node 是否以零宽字符开头
  if ($from.nodeBefore?.isText) {
    const { text } = $from.nodeBefore;
    if (text?.startsWith(strings.ZERO_WIDTH_CHAR)) {
      // 删除第一个字符
      const removeStart = $from.pos - $from.nodeBefore.nodeSize;
      const removeEnd = removeStart + 1; // 只删开头零宽字符
      tr = tr.delete(removeStart, removeEnd);
      return tr;
    }
  }
  // 或者再补 $from.nodeAfter 的情况（一般只需要 nodeBefore）
  return null;
}

export function handleCompositionEndLogic(view: EditorView) {
  // composition 结束时再移除零宽字符
  const { state, dispatch } = view;
  const { $from } = state.selection;
  const { tr } = state;
  const modified = removeZeroWidthCharForComposition($from, tr);
  if (modified) {
    dispatch(tr);
  }
}
export function handleTextInputLogic(
  view: EditorView,
  from: number,
  to: number,
  text: string,
) {
  void from;
  void to;
  const { state, dispatch } = view;
  const { $from } = state.selection;
  let { tr } = state;
  const modified = removeZeroWidthChar($from, tr);

  // Remove zero-width characters before inserting text
  if (modified) {
    tr = tr.insertText(text, tr.selection.from, tr.selection.to);
    dispatch(tr);
    return true; // prevent default
  }
  return false; // continue default behavior
}

export function handleZeroWidthCharLogic(newState: EditorState) {
  const todoPositions: number[] = [];
  let { tr } = newState;

  newState.doc.descendants((node, pos, parent) => {
    /**
     * 如果连续两个节点都是 custom slot，则需要在两个节点中间插入零宽字符，用于保证
     * - 对于 input-slot，光标可以移动到两个 input-slot 之间，删除时可以不强制插入hard break
     * - 对于其他的非输入类型的 custom-slot，光标高度正确显示
     */
    if (node.attrs.isCustomSlot) {
      let nodeIndex = -1;
      let i = 0;
      parent?.forEach((child) => {
        if (child === node) {
          nodeIndex = i;
        }
        i += 1;
      });
      if (
        nodeIndex > -1 &&
        parent?.childCount &&
        nodeIndex < parent?.childCount - 1
      ) {
        const nextSibling = parent?.child(nodeIndex + 1);
        if (nextSibling?.attrs.isCustomSlot) {
          todoPositions.push(pos + node.nodeSize);
        }
      }
    }
  });
  if (todoPositions.length > 0) {
    todoPositions
      .sort((a, b) => b - a)
      .forEach((insertPos) => {
        tr = tr.insertText(
          strings.ZERO_WIDTH_CHAR,
          Number(insertPos),
          Number(insertPos),
        );
      });

    return tr;
  }
  return null;
}

export function getCustomSlotAttribute() {
  return {
    default: true,
    parseHTML: () => true,
    renderHTML: (attributes: { isCustomSlot: boolean }) => ({
      "data-custom-slot": attributes.isCustomSlot ? true : undefined,
    }),
  };
}

/**
 * 通用的 `extra` 属性配置：
 * - parseHTML 安全解析 `data-extra`（非法 JSON 时降级为 undefined，不抛错）
 * - renderHTML 仅在有值时输出 `data-extra`，避免在 DOM 上残留 `{}` 噪音
 *
 * 适用于 mediaTagSlot / modeTagSlot / linkTagSlot 等 atom 节点扩展
 */
export function getExtraAttribute() {
  return {
    default: undefined,
    parseHTML: (element: HTMLElement) => {
      const raw = element.getAttribute("data-extra");
      if (!raw) {
        return undefined;
      }
      try {
        return JSON.parse(raw);
      } catch {
        return undefined;
      }
    },
    renderHTML: (attributes: { extra?: unknown }) =>
      attributes.extra !== undefined
        ? { "data-extra": JSON.stringify(attributes.extra) }
        : {},
  };
}
export function ensureTrailingText(schema: any) {
  void schema;
  return new Plugin({
    appendTransaction(transactions, oldState, newState) {
      void oldState;
      // 只在内容发生变化时修正，防止选区丢失
      // Only correct when content changes to prevent loss of selections
      const docChanged = transactions.some((tr) => tr.docChanged);
      if (!docChanged) {
        return null;
      }
      return handleZeroWidthCharLogic(newState);
    },
    props: {
      handleKeyDown(view, event) {
        const { state, dispatch } = view;
        const { selection } = state;
        const { $from } = selection;

        if (event.key === "Backspace" && selection.empty) {
          /**
           * 相邻自定义节点之间会被插入零宽占位符（见 handleZeroWidthCharLogic），
           * 用于承载光标落点。光标停在占位符之后按 Backspace 时，浏览器原生删除只会
           * 删掉占位符，随后 appendTransaction 立即把它补回，导致前一个节点始终删不
           * 掉、光标被困在占位符上。这里在同一事务内删除「占位符 + 前一个可整体删除
           * 的 atom 节点」，使其表现与「单独删除一个节点」一致；删除后两节点不再相邻，
           * 占位符不会被补回。组合输入（中文等）期间不介入，交回默认逻辑。
           */
          if (
            !event.isComposing &&
            $from.nodeBefore?.isText &&
            $from.nodeBefore.text === strings.ZERO_WIDTH_CHAR
          ) {
            const zeroWidthStart = $from.pos - $from.nodeBefore.nodeSize;
            const prevNode = state.doc.resolve(zeroWidthStart).nodeBefore;
            if (prevNode?.isAtom && prevNode.attrs.isCustomSlot) {
              const begin = zeroWidthStart - prevNode.nodeSize;
              dispatch(state.tr.delete(begin, $from.pos).scrollIntoView());
              event.preventDefault();
              return true;
            }
          }

          /**
           * [长度为 1 的普通文本、光标、 customSlot] ---按下删除按键--->[光标、customSlot]
           * 专用于处理 custom slot 前为一个文本节点，且文本节点中长度为1时候，文本删除不掉的情况
           */
          if (
            $from.nodeBefore?.isText &&
            $from.nodeBefore.text?.length === 1 &&
            $from.nodeBefore.text !== strings.ZERO_WIDTH_CHAR &&
            $from.nodeAfter?.attrs.isCustomSlot
          ) {
            const begin = $from.pos - $from.nodeBefore.nodeSize;
            const end = $from.pos;
            let tr = state.tr.delete(begin, end);
            tr = tr.insertText(strings.ZERO_WIDTH_CHAR, begin, begin);
            dispatch(tr);
            event.preventDefault();
            return true;
          }
        }

        return false;
      },
    },
  });
}
