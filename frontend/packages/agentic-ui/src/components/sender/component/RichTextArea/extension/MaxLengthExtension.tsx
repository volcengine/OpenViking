/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { Extension } from "@tiptap/core";
import { Plugin } from "@tiptap/pm/state";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";

import type RichTextEditor from "../editor";
import { ERichTextType } from "../../../../rich-text-block/rich-text";

type getDocCharCountOptions = {
  getTextCount?: (doc: ProseMirrorNode) => string;
};

const getDocCharCount = (
  doc: ProseMirrorNode,
  options: getDocCharCountOptions,
) => {
  const { getTextCount } = options;

  const text = doc.textBetween(0, doc.content.size, "\n", (node) => {
    if (getTextCount) {
      return getTextCount(node);
    }
    if (node.type.name === "hardBreak") {
      return "\n";
    }
    // 链接 Tag 的实际文本即 src，需要计入字符数
    if (node.type.name === ERichTextType.LinkTag) {
      return node.attrs.src ?? "";
    }
    if (node.isLeaf) {
      return "";
    }
    return "";
  });
  return text.length;
};

export function getMaxLengthExtension(
  richTextEditorRef: React.RefObject<RichTextEditor>,
) {
  return Extension.create({
    name: "ark-max-length",
    addProseMirrorPlugins() {
      return [
        new Plugin({
          filterTransaction: (tr, state) => {
            const { docChanged, doc } = tr;
            const { maxLength, onMaxLengthExceed, getTextCount } =
              richTextEditorRef.current?.getProps() ?? {};

            if (!docChanged || !maxLength) {
              return true;
            }
            const options = getTextCount ? { getTextCount } : {};
            const nextLength = getDocCharCount(doc, options);
            const preLength = getDocCharCount(state.doc, options);
            if (nextLength <= maxLength) {
              return true;
            }

            const currentJson = doc.toJSON();
            const nextValue =
              richTextEditorRef.current?.getValueFromJson(currentJson) ?? [];
            const preValue = richTextEditorRef.current?.getValue() ?? [];
            onMaxLengthExceed?.({
              maxLength,
              nextLength,
              preValue,
              nextValue,
              preLength,
            });
            return false;
          },
        }),
      ];
    },
  });
}
