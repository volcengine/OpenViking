/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

import { ERichTextType } from "../../../../rich-text-block/rich-text";

export type ModeTagInlinePlaceholderOptions = {
  placeholder: () => string;
  getClassName: () => string;
};

const modePlaceholderKey = new PluginKey("ModePlaceholder");

const ModePlaceholder = Extension.create<ModeTagInlinePlaceholderOptions>({
  name: "ModePlaceholder",

  addOptions() {
    return {
      placeholder: () => "",
      getClassName: () => "",
    };
  },

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: modePlaceholderKey,
        props: {
          decorations: (state) => {
            const { doc } = state;

            const placeholderText = this.options.placeholder?.() ?? "";
            if (!placeholderText) {
              return null;
            }

            // 只要有任何 text node（包括空格），就不展示 inline placeholder
            if (doc.textContent.length > 0) {
              return null;
            }

            // “仅 ModeTag”时展示：文档里只能包含 doc/paragraph/modeTagSlot
            // （不能有 mediaTagSlot、hardBreak、mention 等其它节点）
            let modeTagSlotCount = 0;
            let hasOtherNode = false;

            doc.descendants((node) => {
              const { name } = node.type;
              if (name === "doc" || name === "paragraph") {
                return true;
              }

              if (name === ERichTextType.ModeTag) {
                modeTagSlotCount += 1;
                return true;
              }

              hasOtherNode = true;
              return false;
            });

            if (modeTagSlotCount === 0 || hasOtherNode) {
              return null;
            }

            // 找到“包含 modeTagSlot 的 paragraph”，把 placeholder 挂在它的末尾
            let paragraphEndPos: number | null = null;
            doc.descendants((node, pos) => {
              if (node.type.name !== "paragraph") {
                return true;
              }

              let paragraphHasModeTagSlot = false;
              node.forEach((child) => {
                if (child.type.name === ERichTextType.ModeTag) {
                  paragraphHasModeTagSlot = true;
                }
              });

              if (!paragraphHasModeTagSlot) {
                return true;
              }

              paragraphEndPos = pos + node.nodeSize - 1;
              return false;
            });

            if (paragraphEndPos === null) {
              return null;
            }

            const deco = Decoration.widget(
              paragraphEndPos,
              () => {
                const span = document.createElement("span");
                span.className = this.options.getClassName();
                span.setAttribute("data-placeholder", placeholderText);
                return span;
              },
              { side: 1 },
            );

            return DecorationSet.create(doc, [deco]);
          },
        },
      }),
    ];
  },
});

export default ModePlaceholder;
