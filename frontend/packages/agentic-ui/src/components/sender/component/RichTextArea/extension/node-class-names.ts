/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import type { Node } from "@tiptap/pm/model";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

const nodeClassSuffixes: Readonly<Record<string, string | undefined>> = {
  paragraph: "paragraph",
  bulletList: "bullet-list",
  orderedList: "ordered-list",
  listItem: "list-item",
};

// 样式跟随 EditorProps 更新，不写入文档或重建编辑器，保留选区和撤销历史。
export function getNodeClassDecorations(doc: Node, prefixCls: string) {
  const decorations: Decoration[] = [];
  doc.descendants((node, pos) => {
    const suffix = nodeClassSuffixes[node.type.name];
    if (suffix) {
      decorations.push(
        Decoration.node(pos, pos + node.nodeSize, {
          class: `${prefixCls}-${suffix}`,
        }),
      );
    }
  });
  return DecorationSet.create(doc, decorations);
}
